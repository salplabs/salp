//! Transport-only data. No host, filesystem, build, or language-service dependencies.
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

pub const NATIVE_MENU_ACTION_EVENT: &str = "salp:menu-action";
pub const NATIVE_CLOSE_REQUESTED_EVENT: &str = "salp:close-requested";

// Version 9 adds debugger peer identity and passcode confirmation.
// Reject older hosts before dispatching debugger requests.
// Version 11 adds the lint domain.
// Version 12 adds project export as a Bedrock .mctemplate.
// Version 13 adds out-of-band binary structure requests.
// Version 14 adds retained project search sessions.
// Version 15 moves build-session lifecycle requests from project to build.
// Version 16 adds the knowledge domain (live Bedrock docs and vanilla samples).
// Version 17 adds voxel model instances to world/structure binary transports.
// Version 18 adds Script API declaration queries.
// Version 19 adds Git conflict resolution, patch staging and sequence controls.
// Version 20 adds lossless voxel attachments and structure cell reads.
// Version 21 adds progressive structure meshing and region transport statistics.
// Version 22 adds saved-only build sessions and fresh archive exports.
// Version 23 removes legacy base64 retained-structure open/save routes.
// Version 24 adds playable .mcworld archive exports.
// Version 25 adds feature overview queries and saved-build dependency snapshots.
// Version 26 replaces untyped and singular JSON editor model replies with typed batches.
// Version 28 adds the Bedrock Dedicated Server test-runtime domain.
// Version 29 adds provenance-aware, revision-bound symbol reference queries.
// Version 30 adds revision-bound semantic editing plans.
// Version 31 adds the Blockbench art-guide documentation source.
// Version 32 adds versioned export channels.
// Version 33 adds out-of-band binary archive import/export transports.
// Version 34 adds vanilla identifier lists to the language domain.
// Version 35 adds the vanilla block model catalog to the language domain.
// Version 36 packs search hits as columnar arrays with a path string table.
// Version 37 packs resolveBlocks catalogs as flat identifier/texture columns.
// Version 38 carries bytes as frame blobs instead of base64 strings.
// Version 39 returns world preview meshes inline instead of by transport token.
// Version 40 adds the vanilla domain (revision-pinned packs and download caches).
// Version 45 sends voxel meshes as packed quads and region picks as key deltas
// (`SWR7`, `VSS6`, `VSP7`).
// Version 46 sends cube and box faces as rectangles (`SWR8`, `VSS7`, `VSP8`).
// Version 47 adds model asset queries to the language and vanilla domains.
// Version 48 adds Git branch publishing with upstream setup.
// Version 50 layers project queries over a vanilla release and resolves every
// feature visual path (sprites lose `atlasKey`, gain `frameSource`).
// Version 51 answers layered language queries without a session over the
// release alone and drops the vanilla domain's duplicate index routes.
// Version 52 answers go-to-definition layered as a language query and drops
// the vanilla domain's definitions route.
// Version 53 answers which blocks a biome tints through a texture as the
// layered `biomeTints` language query.
// Version 54 drops the language domain's unused vanilla identifier lists.
// Version 55 adds coarse world levels of detail and per-section visibility
// (`SWR9`), and stops mixing rectangle and cross storage in one mesh group.
// Version 56 lists Minecraft installs and mirrors development builds into one.
// Version 57 decodes block textures into one tile array (`blockTextures`).
// Version 58 builds named profiles into several destinations
// (`BuildOptions.profile`, `targets` and `overwrite`, `BuildStats.published`).
// It also builds straight into Minecraft (`unmanaged-pack` errors, config
// `profiles`, destination roots and fallbacks) instead of mirroring builds.
// Export allocations name their entries' digest `sourceDigest`.
// Builds say which reload each Minecraft destination needs, and the desktop
// host serves Send to Device.
// Version 59: the device page follows builds (`DevicePageState`), exports
// say which build they package, and devices can ask for the latest one.
// Version 60 classifies any number of files per request (`classifyFiles`).
// Version 61 pairs each property name pattern with its schema message.
// Version 62 adds the `storage` domain (Settings › Storage) and drops
// `vanilla.cache`/`removeCache`.
// Version 63 adds the `agentThreads` storage area.
// Version 64 adds the `draft` domain and the `projectDrafts` storage area.
// Version 65 adds what stacked drafts and draft folders report.
// Version 66 moves the project areas from `.salp/` to `salp/.local/`.
// Version 67 drops the scaffold `template`: new projects start with empty packs.
// Version 68 renames build modes to `debug`/`production`, `minecraft-preview` to
// `minecraftPreview` and `packName` to `packFolder`, and previews output names.
// Version 69 lets profiles export with their manifests' versions, so an export
// says its `version` and may have no `exportAllocation`.
// Version 70 renames `brand` to `label` and the `bds` target to `server` with
// its `edition`, and drops the export `identity`: the channel decides it.
// Version 71 calls Minecraft Stable or Preview an `edition` everywhere, with one
// `MinecraftEdition` for installs, servers and vanilla packs.
// Version 72 makes export channels optional: `false` or none keeps the UUIDs and
// versions of the manifests, and `forDevice` replaces the export `identity`.
// Version 73 adds local CI runs to the lint domain.
// Version 74 binds debugger and Performance rejoin requests to a specific offer.
// Version 75 adds binary edits and semantic range replies to language batches.
// Version 76 drops string-only editor options and the handover update prompt.
// Version 77 tells what other programs changed in the project.
// Version 78 drops the empty vertex section of world and structure meshes
// (`SWRA`, `VSS8`, `VSP9`).
// Version 79 requires the matching permit to abandon a prepared build.
// Version 80 carries binary build overlays as frame blobs.
// Version 81 added the extension domain on the registry branch.
// Version 82 combines the extension domain with build permits and binary overlays.
pub const PROTOCOL_VERSION: u32 = 82;

macro_rules! wire_enum {
    ($(#[$attribute:meta])* pub enum $name:ident { $($(#[$variant_attribute:meta])* $variant:ident),* $(,)? }) => {
        $(#[$attribute])*
        pub enum $name { $($(#[$variant_attribute])* $variant),* }

        impl $name {
            #[cfg(feature = "typescript")]
            pub const VARIANTS: &'static [Self] = &[$(Self::$variant),*];
        }
    };
}

mod world_requests;
pub use world_requests::*;
mod world;
pub use salp_editor_types::{
    editor_wire, is_image_extension, JsonEditorDiagnostic, JsonEditorModel, SchemaReferencePlace,
    IMAGE_EXTENSIONS,
};
pub use world::*;

mod language;
pub use language::*;
mod scaffold;
pub use scaffold::*;
mod git;
pub use git::*;
mod build;
pub use build::*;
mod lint;
pub use lint::*;
mod ci;
pub use ci::*;
mod knowledge;
pub use knowledge::*;
mod bds;
pub use bds::*;
mod vanilla;
pub use vanilla::*;
mod storage;
pub use storage::*;
mod draft;
mod extension;
pub use draft::*;
pub use extension::*;
mod service;
pub use service::*;
mod diagnostic;
pub use diagnostic::*;
pub mod frame;
pub use frame::Blob;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(untagged)]
pub enum ProjectAuthor {
    Name(String),
    WithLogo {
        name: String,
        #[serde(default)]
        #[cfg_attr(feature = "typescript", ts(optional = nullable))]
        logo: Option<String>,
    },
}

impl ProjectAuthor {
    pub fn name(&self) -> &str {
        match self {
            Self::Name(name) | Self::WithLogo { name, .. } => name,
        }
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct IdeProjectConfigSnapshot {
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    #[cfg_attr(feature = "typescript", ts(optional = nullable))]
    pub packs: BTreeMap<String, String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typescript", ts(optional))]
    pub namespace: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typescript", ts(optional))]
    pub target_version: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typescript", ts(optional))]
    pub experimental_gameplay: Option<BTreeMap<String, bool>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typescript", ts(optional))]
    pub description: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typescript", ts(optional))]
    pub authors: Option<Vec<ProjectAuthor>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typescript", ts(optional))]
    pub bds_project: Option<bool>,
    /// Spaces per level of formatted JSON (`salp.format.indent`); absent for tabs.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typescript", ts(optional))]
    pub indent_spaces: Option<u8>,
    /// Built-in and configured build profiles, resolved; none while `config.json`
    /// is mid-edit.
    pub profiles: Vec<ProfileSummary>,
}

/// A build profile as the profile picker shows it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct ProfileSummary {
    pub name: String,
    pub mode: BuildMode,
    /// Target names and folders, in order; empty publishes to the fallback folder.
    pub targets: Vec<String>,
    /// Plays on Minecraft Preview rather than release.
    pub preview: bool,
    /// Defined or overridden in `salp.profiles`, rather than built in.
    pub configured: bool,
    /// The profile it extends: the one its entry names, else the one it follows
    /// by default (`ci` follows `release`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typescript", ts(optional))]
    pub extends: Option<String>,
    /// What exports with this profile make, in order; unset fields use the
    /// defaults. A single export makes the first.
    pub exports: Vec<ProfileExportSummary>,
    /// The Dedicated Server this profile pins, if any.
    pub server: ProfileServerSummary,
    /// Template for the folder packs get in destinations.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typescript", ts(optional))]
    pub pack_folder: Option<String>,
    /// The folders `pack_folder` makes of the project's packs; unset with the default names.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typescript", ts(optional))]
    pub pack_folders: Option<Vec<PackFolderSummary>>,
    /// Recoverable warnings fail builds.
    pub strict: bool,
    /// The export channel of its exports, unless one chooses its own. Without
    /// one, packs keep the UUIDs and versions of their manifests.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typescript", ts(optional))]
    pub channel: Option<String>,
    /// The label on its packs, unless an export names its own; empty for none.
    /// Without one, development packs carry the profile's name.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typescript", ts(optional))]
    pub label: Option<String>,
    /// The profile's own `salp.profiles` entry as written, when it has one:
    /// fields it leaves out come from what it extends.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typescript", ts(type = "Record<string, unknown>", optional))]
    pub config: Option<serde_json::Value>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct ProfileExportSummary {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typescript", ts(optional))]
    pub format: Option<ExportFormat>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typescript", ts(optional))]
    pub packs: Option<Vec<String>>,
    /// Instead of the profile's.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typescript", ts(optional))]
    pub channel: Option<ExportChannel>,
    /// Instead of the profile's; empty for none.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typescript", ts(optional))]
    pub label: Option<String>,
    /// For world formats: the project world folder.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typescript", ts(optional))]
    pub world: Option<String>,
    /// Template for the archives' names, without their extension.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typescript", ts(optional))]
    pub file_name: Option<String>,
    /// What the archives are called, at an example version.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typescript", ts(optional))]
    pub archives: Option<Vec<String>>,
}

/// A pack's source folder and the folder a build puts it in.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct PackFolderSummary {
    pub pack: String,
    pub folder: String,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct ProfileServerSummary {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typescript", ts(optional))]
    pub edition: Option<MinecraftEdition>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typescript", ts(optional))]
    pub version: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct SourceRequest {
    pub source: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct FormatSourceRequest {
    /// Selects the formatter by its extension.
    pub path: String,
    pub source: String,
    /// The project's `config.json`, for `salp.format.indent`; tabs without one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typescript", ts(optional))]
    pub config: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct ClassifyFilesRequest {
    pub files: Vec<FileToClassify>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct FileToClassify {
    pub path: String,
    #[serde(default)]
    #[cfg_attr(feature = "typescript", ts(optional = nullable))]
    pub source: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct SearchProjectRequest {
    pub root_path: String,
    pub overlays: Vec<SearchDocument>,
    pub query: SearchQuery,
    #[serde(default)]
    #[cfg_attr(feature = "typescript", ts(optional = nullable, type = "number | null"))]
    pub live_revision: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct SearchSessionRequest {
    pub session_id: String,
    /// Supersede previous opted-in queries in this session. Independent queries
    /// retain their own complete results and never cancel interactive searches.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typescript", ts(optional))]
    pub supersede: Option<bool>,
    /// Monotonic client intent for opted-in searches. Older/equal generations
    /// cannot supersede newer work; omission preserves admission-order behavior.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typescript", ts(optional, type = "number"))]
    pub supersede_generation: Option<u64>,
    pub overlays: Vec<SearchDocument>,
    pub query: SearchQuery,
    #[serde(default)]
    #[cfg_attr(feature = "typescript", ts(optional = nullable, type = "number | null"))]
    pub live_revision: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct SearchReplaceRequest {
    pub documents: Vec<SearchDocument>,
    pub query: SearchQuery,
    pub replacement: String,
    #[serde(default)]
    #[cfg_attr(feature = "typescript", ts(optional = nullable, type = "number | null"))]
    pub live_revision: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum NativeMenuEntry {
    Action {
        id: String,
        title: String,
        #[cfg_attr(feature = "typescript", ts(optional = nullable))]
        icon: Option<String>,
        #[cfg_attr(feature = "typescript", ts(optional = nullable))]
        accelerator: Option<String>,
        enabled: bool,
        #[cfg_attr(feature = "typescript", ts(optional = nullable))]
        checked: Option<bool>,
    },
    Separator,
    Submenu {
        label: String,
        #[cfg_attr(feature = "typescript", ts(optional = nullable))]
        icon: Option<String>,
        #[serde(default = "default_native_menu_enabled")]
        #[cfg_attr(feature = "typescript", ts(optional = nullable))]
        enabled: bool,
        entries: Vec<NativeMenuEntry>,
    },
}

fn default_native_menu_enabled() -> bool {
    true
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct NativeMenuGroup {
    pub label: String,
    pub entries: Vec<NativeMenuEntry>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct NativeMenuUpdateRequest {
    pub groups: Vec<NativeMenuGroup>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
pub struct NativeCloseReadyRequest {
    pub ready: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct NativeCloseResolveRequest {
    pub allow_exit: bool,
}

/// Update channel of the desktop app. Each channel also receives every
/// newer release of the more stable channels.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub enum UpdateChannel {
    Stable,
    Beta,
    Nightly,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
pub struct NativeUpdateCheckRequest {
    pub channel: UpdateChannel,
}

/// One exact desktop release to install, older or newer than the running one.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
pub struct NativeVersionRequest {
    pub version: String,
}

/// A signed desktop release that can be downloaded in the background.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct NativeUpdate {
    pub version: String,
    pub current_version: String,
    /// Channel whose manifest offered this release.
    pub channel: UpdateChannel,
    pub notes: Option<String>,
    /// The release is older than the running build, which came from a less
    /// stable channel. Only installed when the user asks for it explicitly.
    pub downgrade: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct NativeUpdateProgress {
    #[cfg_attr(feature = "typescript", ts(type = "number"))]
    pub downloaded: u64,
    #[cfg_attr(feature = "typescript", ts(type = "number | null"))]
    pub total: Option<u64>,
}

/// The desktop's link to devices on this network: a page they download the
/// latest Development Export from.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct DeviceLinkStatus {
    pub running: bool,
    /// The page phones on this network open, behind a random token.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typescript", ts(optional))]
    pub url: Option<String>,
    /// The page's address as a QR code.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typescript", ts(optional))]
    pub qr: Option<DeviceQr>,
    /// The export the page offers.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typescript", ts(optional))]
    pub export: Option<DeviceExport>,
    /// A device asked for the latest build and waits for its export.
    pub requested: bool,
}

/// A QR code: `size` modules per side, `modules` row by row, `1` for dark.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct DeviceQr {
    pub size: u32,
    pub modules: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct DeviceExport {
    /// Such as `dev 1.0.4`.
    pub label: String,
    /// Its version, such as `1.0.4`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typescript", ts(optional))]
    pub version: Option<String>,
    pub files: Vec<DeviceFile>,
    /// Rises when the page offers other files.
    pub revision: u32,
    /// The build it packages, as [`DeviceBuild::sequence`] counts them.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typescript", ts(optional))]
    pub build: Option<u32>,
    /// When it was published, in milliseconds since the Unix epoch.
    #[cfg_attr(feature = "typescript", ts(type = "number"))]
    pub at: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct DeviceFile {
    pub name: String,
    #[cfg_attr(feature = "typescript", ts(type = "number"))]
    pub bytes: u64,
}

wire_enum! {
    #[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
    #[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
    #[serde(rename_all = "camelCase")]
    pub enum DeviceBuildPhase {
        Building,
        Succeeded,
        Failed,
    }
}

/// The project's latest build, as the device page shows it.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct DeviceBuild {
    /// Counts the builds since the link started; an export names the one it packages.
    pub sequence: u32,
    pub phase: DeviceBuildPhase,
    /// When it started or finished, in milliseconds since the Unix epoch.
    #[cfg_attr(feature = "typescript", ts(type = "number"))]
    pub at: u64,
    /// Why it failed.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typescript", ts(optional))]
    pub message: Option<String>,
}

/// What the device page names: the project and the profile its builds use.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct DeviceProject {
    pub name: String,
    pub profile: String,
    /// The label exported packs carry, such as `dev` in "My Pack [dev]".
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typescript", ts(optional))]
    pub label: Option<String>,
}

/// The desktop's report of a build to the device page.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct DeviceBuildUpdate {
    pub project: DeviceProject,
    pub build: DeviceBuild,
}

/// What the device page shows, from `GET state`. Long polls with
/// `?after=<revision>` answer once the revision rises.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct DevicePageState {
    /// Rises with every change the page shows.
    #[cfg_attr(feature = "typescript", ts(type = "number"))]
    pub revision: u64,
    /// The server's clock, in milliseconds since the Unix epoch, so the page
    /// can tell how long ago things happened by its own.
    #[cfg_attr(feature = "typescript", ts(type = "number"))]
    pub now: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typescript", ts(optional))]
    pub project: Option<DeviceProject>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typescript", ts(optional))]
    pub build: Option<DeviceBuild>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typescript", ts(optional))]
    pub export: Option<DeviceExport>,
    /// A device asked for the latest build, and Salp is packaging it.
    pub preparing: bool,
    /// Why packaging the latest build failed.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typescript", ts(optional))]
    pub problem: Option<String>,
}

#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectPathRequest {
    pub root_path: String,
    pub path: String,
}

#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectWriteRequest {
    pub root_path: String,
    pub path: String,
    pub content: String,
}

#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectPathTransferRequest {
    pub root_path: String,
    pub from: String,
    pub to: String,
}

#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PathRequest {
    pub path: String,
}

#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TerminalWriteRequest {
    pub session_id: String,
    pub input: String,
}

#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectScaffoldRequest {
    pub path: String,
    pub options: ScaffoldRequest,
}

#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectLibraryScaffoldRequest {
    pub library_path: String,
    pub options: ScaffoldRequest,
}

#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RecentProject {
    pub id: String,
    pub name: String,
    pub path: String,
    #[cfg_attr(feature = "typescript", ts(type = "number"))]
    pub last_opened_at: u64,
    #[cfg_attr(feature = "typescript", ts(type = "number"))]
    pub created_at: u64,
}

#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeProjectLibrary {
    pub id: String,
    pub name: String,
    pub path: String,
    #[cfg_attr(feature = "typescript", ts(type = "number"))]
    pub last_used_at: u64,
    #[cfg_attr(feature = "typescript", ts(type = "number"))]
    pub created_at: u64,
}

#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveRecentProjectRequest {
    pub entry: RecentProject,
}

#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveNativeProjectLibraryRequest {
    pub entry: NativeProjectLibrary,
}

#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IdRequest {
    pub id: String,
}

#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectFavoriteRequest {
    pub path: String,
    pub favorite: bool,
}

#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectImportRequest {
    pub root_path: String,
    pub destination: String,
    #[cfg_attr(feature = "typescript", ts(type = "Uint8Array"))]
    pub bytes: Blob,
}

/// Make a folder of packs a project called `name`.
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectAdoptRequest {
    pub root_path: String,
    pub name: String,
}

/// Filesystem entries use the same closed set of kinds on every host.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(rename_all = "lowercase")]
pub enum FsEntryKind {
    File,
    Directory,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct FsEntry {
    pub name: String,
    pub path: String,
    pub kind: FsEntryKind,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct NativeTerminalOpened {
    pub session_id: String,
    pub shell: String,
    pub cwd: String,
    pub cwd_probe: String,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(rename_all = "lowercase")]
pub enum NativeTerminalEventKind {
    Output,
    Exit,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(rename_all = "lowercase")]
pub enum NativeTerminalStream {
    Stdout,
    Stderr,
}

/// Preserve null fields emitted by desktop; these are not omitted on the wire.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct NativeTerminalEvent {
    pub session_id: String,
    pub kind: NativeTerminalEventKind,
    pub stream: Option<NativeTerminalStream>,
    pub data: Option<String>,
    pub exit_code: Option<i32>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct ProtocolInfo {
    pub protocol_version: u32,
    pub capabilities: Vec<HostCapability>,
}

wire_enum! {
    #[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
    #[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
    #[serde(rename_all = "kebab-case")]
    pub enum HostCapability {
        Build,
        Search,
        Language,
        World,
        BinaryOverlays,
        Debugger,
        ContentLog,
        Lint,
        Knowledge,
        Bds,
        Vanilla,
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct SourceDelta {
    #[cfg_attr(feature = "typescript", ts(type = "number"))]
    pub revision: u64,
    pub changed: Vec<String>,
}

wire_enum! {
    #[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
    #[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
    #[serde(rename_all = "kebab-case")]
    pub enum ErrorCode {
        Cancelled,
        Closed,
        StaleRevision,
        PermissionDenied,
        NotFound,
        InvalidInput,
        ProtocolMismatch,
        CommitFailed,
        RollbackFailed,
        /// A destination holds a pack Salp didn't write; see [`HostError::overwrite`].
        UnmanagedPack,
        Internal,
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct HostError {
    pub code: ErrorCode,
    pub message: String,
    pub paths: Vec<String>,
    pub causes: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typescript", ts(optional))]
    pub diagnostic: Option<Box<DiagnosticReport>>,
    /// The overwrite rule (`pack@destination`) that would let the request replace
    /// what blocked it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typescript", ts(optional))]
    pub overwrite: Option<String>,
}

impl HostError {
    pub fn new(code: ErrorCode, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
            paths: Vec::new(),
            causes: Vec::new(),
            diagnostic: None,
            overwrite: None,
        }
    }

    pub fn unsupported(message: impl Into<String>) -> Self {
        Self::new(ErrorCode::InvalidInput, message)
    }

    pub fn with_paths(mut self, paths: impl IntoIterator<Item = impl Into<String>>) -> Self {
        self.paths = paths.into_iter().map(Into::into).collect();
        self
    }

    pub fn with_causes(mut self, causes: impl IntoIterator<Item = impl Into<String>>) -> Self {
        self.causes = causes.into_iter().map(Into::into).collect();
        self
    }
}

impl std::fmt::Display for HostError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.message)
    }
}

impl std::error::Error for HostError {}

#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[derive(Debug, Clone, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchQuery {
    pub pattern: String,
    #[serde(default)]
    pub case_sensitive: bool,
    #[serde(default)]
    pub whole_word: bool,
    #[serde(default)]
    pub regex: bool,
    #[serde(default)]
    pub include_globs: Vec<String>,
    #[serde(default)]
    pub exclude_globs: Vec<String>,
    /// Controller / workspace revision the client observed when issuing search.
    /// Hosts pass the live revision separately so Rust can reject stale requests.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typescript", ts(optional, type = "number"))]
    pub expected_revision: Option<u64>,
}

#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchMatch {
    pub path: String,
    pub line: usize,
    pub column: usize,
    pub end_column: usize,
    pub preview: String,
    /// One-based UTF-16 column where a bounded preview starts. Absent for full lines.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typescript", ts(optional, type = "number"))]
    pub preview_start_column: Option<usize>,
    /// The original line continues beyond the bounded preview.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typescript", ts(optional))]
    pub preview_truncated_end: Option<bool>,
}

/// Columnar search hits: shared path table + parallel per-match columns.
///
/// Repeated path strings dominate AoS JSON for large result sets; packing them
/// once keeps wire encode/decode off the per-hit object tax.
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[derive(Debug, Clone, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SearchMatchColumns {
    pub paths: Vec<String>,
    #[cfg_attr(feature = "typescript", ts(type = "Array<number>"))]
    pub path_index: Vec<u32>,
    #[cfg_attr(feature = "typescript", ts(type = "Array<number>"))]
    pub line: Vec<u32>,
    #[cfg_attr(feature = "typescript", ts(type = "Array<number>"))]
    pub column: Vec<u32>,
    #[cfg_attr(feature = "typescript", ts(type = "Array<number>"))]
    pub end_column: Vec<u32>,
    pub preview: Vec<String>,
    /// `0` means absent; otherwise a one-based UTF-16 column.
    #[cfg_attr(feature = "typescript", ts(type = "Array<number>"))]
    pub preview_start_column: Vec<u32>,
    pub preview_truncated_end: Vec<bool>,
}

impl SearchMatchColumns {
    pub fn len(&self) -> usize {
        self.path_index.len()
    }

    pub fn is_empty(&self) -> bool {
        self.path_index.is_empty()
    }

    pub fn from_matches(matches: Vec<SearchMatch>) -> Self {
        let mut paths = Vec::new();
        let mut path_lookup = std::collections::HashMap::<String, u32>::new();
        let mut columns = Self {
            paths: Vec::new(),
            path_index: Vec::with_capacity(matches.len()),
            line: Vec::with_capacity(matches.len()),
            column: Vec::with_capacity(matches.len()),
            end_column: Vec::with_capacity(matches.len()),
            preview: Vec::with_capacity(matches.len()),
            preview_start_column: Vec::with_capacity(matches.len()),
            preview_truncated_end: Vec::with_capacity(matches.len()),
        };
        for hit in matches {
            let index = if let Some(&index) = path_lookup.get(&hit.path) {
                index
            } else {
                let index = paths.len() as u32;
                path_lookup.insert(hit.path.clone(), index);
                paths.push(hit.path);
                index
            };
            columns.path_index.push(index);
            columns.line.push(hit.line as u32);
            columns.column.push(hit.column as u32);
            columns.end_column.push(hit.end_column as u32);
            columns.preview.push(hit.preview);
            columns
                .preview_start_column
                .push(hit.preview_start_column.unwrap_or(0) as u32);
            columns
                .preview_truncated_end
                .push(hit.preview_truncated_end.unwrap_or(false));
        }
        columns.paths = paths;
        columns
    }

    pub fn into_matches(self) -> Vec<SearchMatch> {
        let Self {
            paths,
            path_index,
            line,
            column,
            end_column,
            preview,
            preview_start_column,
            preview_truncated_end,
        } = self;
        path_index
            .into_iter()
            .zip(line)
            .zip(column)
            .zip(end_column)
            .zip(preview)
            .zip(preview_start_column)
            .zip(preview_truncated_end)
            .map(
                |(
                    (((((path_index, line), column), end_column), preview), preview_start_column),
                    preview_truncated_end,
                )| {
                    SearchMatch {
                        path: paths.get(path_index as usize).cloned().unwrap_or_default(),
                        line: line as usize,
                        column: column as usize,
                        end_column: end_column as usize,
                        preview,
                        preview_start_column: (preview_start_column > 0)
                            .then_some(preview_start_column as usize),
                        preview_truncated_end: preview_truncated_end.then_some(true),
                    }
                },
            )
            .collect()
    }
}

/// Effective working-tree text supplied by an editor or a workspace snapshot.
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchDocument {
    pub path: String,
    pub source: String,
}

#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SourceReplacement {
    pub path: String,
    pub before: String,
    pub after: String,
    pub replacements: usize,
}
#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn world_block_library_columns_preserve_catalog_on_wire() {
        let mut library = WorldBlockLibrary::default();
        library.blocks.insert(
            "minecraft:stone".into(),
            WorldBlockDefinition {
                identifier: "minecraft:stone".into(),
                texture: Some("stone".into()),
                face_textures: [
                    ("up".into(), "stone_top".into()),
                    ("down".into(), "stone".into()),
                ]
                .into_iter()
                .collect(),
                source: WorldBlockSource::Vanilla,
                supported: true,
            },
        );
        library
            .textures
            .insert("stone".into(), "textures/blocks/stone".into());
        library.inventory_shapes = Some(
            [("minecraft:stone_slab".into(), vec![[0, 0, 0, 16, 8, 16]])]
                .into_iter()
                .collect(),
        );
        let columns = WorldBlockLibraryColumns::from_library(library);
        assert_eq!(columns.identifiers, ["minecraft:stone"]);
        assert_eq!(columns.texture, [Some("stone".into())]);
        assert_eq!(columns.face_keys, ["up", "down"]);
        assert_eq!(columns.face_start, [0]);
        assert_eq!(columns.face_count, [2]);
        assert_eq!(columns.face_key_index, [0, 1]);
        assert_eq!(columns.face_texture, ["stone_top", "stone"]);
        assert_eq!(columns.source, [0]);
        assert_eq!(columns.supported, [true]);
        assert_eq!(columns.texture_aliases, ["stone"]);
        assert_eq!(columns.texture_paths, ["textures/blocks/stone"]);
        let wire = serde_json::to_value(&columns).unwrap();
        assert_eq!(
            wire["inventoryShapes"]["minecraft:stone_slab"],
            serde_json::json!([[0, 0, 0, 16, 8, 16]])
        );
    }

    #[test]
    fn search_match_columns_round_trip_dedupes_paths() {
        let matches = vec![
            SearchMatch {
                path: "BP/a.json".into(),
                line: 1,
                column: 2,
                end_column: 4,
                preview: "ab".into(),
                preview_start_column: Some(1),
                preview_truncated_end: None,
            },
            SearchMatch {
                path: "BP/a.json".into(),
                line: 3,
                column: 1,
                end_column: 2,
                preview: "c".into(),
                preview_start_column: None,
                preview_truncated_end: Some(true),
            },
            SearchMatch {
                path: "RP/b.json".into(),
                line: 9,
                column: 4,
                end_column: 8,
                preview: "de".into(),
                preview_start_column: None,
                preview_truncated_end: None,
            },
        ];
        let columns = SearchMatchColumns::from_matches(matches.clone());
        assert_eq!(columns.paths, ["BP/a.json", "RP/b.json"]);
        assert_eq!(columns.path_index, [0, 0, 1]);
        assert_eq!(columns.into_matches(), matches);
    }

    #[test]
    fn capability_wire_format_is_identical_across_hosts() {
        for browser in [false, true] {
            let value = serde_json::to_value(SalpCapabilities {
                version: "test".into(),
                build: true,
                session: true,
                lsp: true,
                file_system_access_required: browser,
                modes: vec![BuildMode::Debug, BuildMode::Production],
            })
            .unwrap();
            assert_eq!(
                value,
                serde_json::json!({
                    "version": "test", "build": true, "session": true, "lsp": true,
                    "fileSystemAccessRequired": browser,
                    "modes": ["debug", "production"]
                })
            );
        }
    }

    #[test]
    fn build_stats_include_required_input_revision() {
        let value = serde_json::to_value(BuildStats {
            files_written: 1,
            files_cached: 2,
            files_rebuilt: 3,
            files_discovered: 4,
            files_omitted: 0,
            files_pruned: 0,
            artifact_hits: 5,
            artifact_misses: 1,
            input_revision: 9,
            warnings: vec!["w".into()],
            profile: None,
            published: Vec::new(),
            unlisted_extensions: Vec::new(),
        })
        .unwrap();
        assert_eq!(value["inputRevision"], 9);
        assert!(value.get("profile").is_none());
    }

    #[test]
    fn commit_permit_is_session_plus_revision() {
        let value = serde_json::to_value(CommitPermit {
            session: "s1".into(),
            revision: 3,
        })
        .unwrap();
        assert_eq!(value, serde_json::json!({ "session": "s1", "revision": 3 }));
    }

    #[test]
    fn build_session_lifecycle_has_no_legacy_project_route() {
        let wire = serde_json::json!({
            "domain": "build",
            "request": { "type": "disposeSession", "sessionId": "build-1" }
        });
        let request: Request = serde_json::from_value(wire.clone()).unwrap();
        let Request::Build(BuildRequest::DisposeSession(request)) = request else {
            panic!("expected the build lifecycle route");
        };
        assert_eq!(request.session_id, BuildSessionId::from("build-1"));
        let mut legacy = wire;
        legacy["domain"] = "project".into();
        assert!(serde_json::from_value::<Request>(legacy).is_err());
    }

    #[test]
    fn service_envelopes_round_trip_lists_and_camel_case_session_fields() {
        let request = serde_json::to_value(Request::Build(BuildRequest::DisposeSession(
            BuildSessionRequest {
                session_id: "s1".into(),
            },
        )))
        .unwrap();
        assert_eq!(
            request,
            serde_json::json!({
                "domain": "build",
                "request": { "type": "disposeSession", "sessionId": "s1" }
            })
        );
        let response = Response::Fs(FsResponse::Paths {
            paths: vec!["BP/a.json".into()],
        });
        let wire = serde_json::to_value(&response).unwrap();
        assert_eq!(wire["response"]["paths"][0], "BP/a.json");
        let bytes = serde_json::to_value(Response::Fs(FsResponse::Bytes {
            contents: Blob::from(vec![0]),
        }))
        .unwrap();
        assert_eq!(bytes["response"]["contents"], "AA==");
        let decoded: Response = serde_json::from_value(wire).unwrap();
        assert!(matches!(decoded, Response::Fs(FsResponse::Paths { paths }) if paths.len() == 1));
    }

    #[test]
    fn raw_json_is_sent_as_read_and_decodes_through_tagged_enums() {
        let raw =
            |text: &str| RawJson(serde_json::value::RawValue::from_string(text.into()).unwrap());
        let response = Response::Language(LanguageResponse::BlockModels {
            models: raw(r#"{"b":1,"a":[2]}"#),
        });
        let frame = frame::encode(&response).unwrap();
        let json = std::str::from_utf8(&frame[4..]).unwrap();
        assert!(json.contains(r#""models":{"b":1,"a":[2]}"#), "{json}");
        let decoded: Response = frame::decode(&frame).unwrap();
        let Response::Language(LanguageResponse::BlockModels { models }) = decoded else {
            panic!("expected block models");
        };
        assert_eq!(models.0.get(), r#"{"b":1,"a":[2]}"#);
    }

    struct FsOnly;
    impl ServedDomains for FsOnly {
        const DOMAINS: &'static [Domain] = &[Domain::Fs];
    }

    fn json_frame(json: &str) -> Vec<u8> {
        let mut frame = (json.len() as u32).to_le_bytes().to_vec();
        frame.extend_from_slice(json.as_bytes());
        frame.extend_from_slice(&0u32.to_le_bytes());
        frame
    }

    #[test]
    fn served_domains_decode_as_the_derived_envelope_does() {
        let request = Request::Fs(FsRequest::WriteBytes(ProjectBytesWriteRequest {
            root_path: "/p".into(),
            path: "a.png".into(),
            contents: Blob::from(vec![1, 2, 3]),
        }));
        let decoded = Request::decode_served::<FsOnly>(&frame::encode(&request).unwrap());
        let Request::Fs(FsRequest::WriteBytes(body)) = decoded.unwrap().unwrap() else {
            panic!("expected a byte write");
        };
        assert_eq!(body.contents, Blob::from(vec![1, 2, 3]));

        // The tag may follow its body, and unknown keys are ignored.
        let body = r#""request":{"type":"readText","rootPath":"/p","path":"a"}"#;
        for json in [
            format!(r#"{{"domain":"fs",{body}}}"#),
            format!(r#"{{{body},"extra":[1],"domain":"fs"}}"#),
        ] {
            let frame = json_frame(&json);
            assert!(matches!(
                Request::decode_served::<FsOnly>(&frame).unwrap(),
                Ok(Request::Fs(FsRequest::ReadText(body))) if body.path == "a"
            ));
            assert!(frame::decode::<Request>(&frame).is_ok());
        }
        for json in [
            "{}".to_owned(),
            r#"{"domain":"fs"}"#.to_owned(),
            format!("{{{body}}}"),
            format!(r#"{{"domain":"nope",{body}}}"#),
            format!(r#"{{"domain":"fs","domain":"fs",{body}}}"#),
            format!(r#"{{"domain":"fs",{body},{body}}}"#),
            r#"{"domain":"fs","request":{"type":"nope"}}"#.to_owned(),
        ] {
            let frame = json_frame(&json);
            assert!(Request::decode_served::<FsOnly>(&frame).is_err(), "{json}");
            assert!(frame::decode::<Request>(&frame).is_err(), "{json}");
        }
    }

    #[test]
    fn unserved_domains_are_named_without_reading_their_body() {
        assert_eq!(Domain::ALL.len(), SERVICE_ROUTES.len());
        for (domain, (wire, _)) in Domain::ALL.iter().zip(SERVICE_ROUTES) {
            assert_eq!(serde_json::to_value(domain).unwrap(), *wire);
            if *domain == Domain::Fs {
                continue;
            }
            for json in [
                format!(r#"{{"domain":"{wire}","request":{{"type":"nope"}}}}"#),
                format!(r#"{{"request":{{"type":"nope"}},"domain":"{wire}"}}"#),
            ] {
                let decoded = Request::decode_served::<FsOnly>(&json_frame(&json)).unwrap();
                assert_eq!(decoded.unwrap_err(), *domain);
            }
        }
    }

    #[test]
    fn served_responses_encode_as_the_derived_envelope_does() {
        let response = Response::Fs(FsResponse::Bytes {
            contents: Blob::from(vec![4, 5]),
        });
        assert_eq!(
            response.encode_served::<FsOnly>().unwrap(),
            frame::encode(&response).unwrap()
        );
        assert!(Response::Search(SearchResponse::Empty)
            .encode_served::<FsOnly>()
            .is_err());
    }

    #[test]
    fn host_error_wire_includes_causes() {
        let value = serde_json::to_value(
            HostError::new(ErrorCode::RollbackFailed, "rollback failed")
                .with_paths(["a.json"])
                .with_causes(["write failed"]),
        )
        .unwrap();
        assert_eq!(
            value,
            serde_json::json!({
                "code": "rollback-failed",
                "message": "rollback failed",
                "paths": ["a.json"],
                "causes": ["write failed"]
            })
        );
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(rename_all = "kebab-case")]
pub enum ChangeKind {
    Upsert,
    Remove,
    Directory,
    Rescan,
    Overlay,
    OverlayRemove,
    BinaryOverlay,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(untagged)]
pub enum SessionChange {
    Path(String),
    Entry {
        path: String,
        #[serde(default)]
        #[cfg_attr(feature = "typescript", ts(optional))]
        kind: Option<ChangeKind>,
        #[serde(default)]
        #[cfg_attr(feature = "typescript", ts(optional))]
        source: Option<String>,
        #[serde(default)]
        #[cfg_attr(feature = "typescript", ts(optional, type = "Uint8Array"))]
        bytes: Option<Blob>,
    },
}

#[cfg(test)]
mod change_tests {
    use super::*;

    #[test]
    fn scaffold_results_are_typed_and_preserve_flat_library_payloads() {
        let result = ScaffoldLibraryResult {
            result: ScaffoldResult {
                namespace: "demo".into(),
                pack_types: vec![ScaffoldPackType::BehaviorPack],
            },
            path: "/tmp/projects/Demo".into(),
        };
        assert_eq!(
            serde_json::to_value(result).unwrap(),
            serde_json::json!({
                "namespace": "demo", "packTypes": ["behaviorPack"],
                "path": "/tmp/projects/Demo",
            })
        );
        assert!(
            serde_json::from_value::<ScaffoldRequest>(serde_json::json!({
                "name": "Demo", "packTypes": ["unknown"],
            }))
            .is_err()
        );
    }

    #[test]
    fn native_terminal_events_preserve_null_fields_and_reject_unknown_kinds() {
        let event = NativeTerminalEvent {
            session_id: "terminal-1".into(),
            kind: NativeTerminalEventKind::Exit,
            stream: None,
            data: None,
            exit_code: Some(0),
        };
        assert_eq!(
            serde_json::to_value(event).unwrap(),
            serde_json::json!({
                "sessionId": "terminal-1", "kind": "exit", "stream": null,
                "data": null, "exitCode": 0,
            })
        );
        assert!(
            serde_json::from_value::<NativeTerminalEvent>(serde_json::json!({
                "sessionId": "terminal-1", "kind": "unknown", "stream": null,
                "data": null, "exitCode": null,
            }))
            .is_err()
        );
        assert!(serde_json::from_value::<FsEntry>(serde_json::json!({
            "name": "a", "path": "a", "kind": "unknown",
        }))
        .is_err());
    }

    #[test]
    fn git_transport_preserves_nullable_fields_and_request_casing() {
        let diff = GitDiff {
            path: Some("a.json".into()),
            original_path: None,
            staged: false,
            patch: String::new(),
            original: None,
            modified: None,
            texture: None,
            conflict: None,
        };
        let json = serde_json::to_value(diff).unwrap();
        assert_eq!(json["path"], "a.json");
        for field in [
            "originalPath",
            "original",
            "modified",
            "texture",
            "conflict",
        ] {
            assert!(json.get(field).unwrap().is_null(), "{field}");
        }
        let request: GitDiffRequest = serde_json::from_value(serde_json::json!({
            "rootPath": "/tmp/project", "path": null, "originalPath": null, "staged": true,
        }))
        .unwrap();
        assert_eq!(request.root_path, "/tmp/project");
        assert!(request.staged);
        assert!(request.path.is_none());
    }

    #[test]
    fn binary_overlay_travels_as_one_frame_blob() {
        let bytes = (0..=255).cycle().take(65536).collect::<Vec<u8>>();
        let change = SessionChange::Entry {
            path: "RP/image.png".into(),
            kind: Some(ChangeKind::BinaryOverlay),
            source: None,
            bytes: Some(bytes.clone().into()),
        };
        let encoded = frame::encode(&change).unwrap();
        assert!(encoded.len() < bytes.len() + 256);
        let SessionChange::Entry {
            bytes: Some(decoded),
            kind: Some(ChangeKind::BinaryOverlay),
            ..
        } = frame::decode(&encoded).unwrap()
        else {
            panic!("expected binary overlay");
        };
        assert_eq!(&*decoded, bytes);
    }

    #[test]
    fn rejects_unknown_mutation_kinds_and_invalid_bytes() {
        assert!(serde_json::from_str::<SessionChange>(r#"{"path":"a","kind":"typo"}"#).is_err());
        assert!(serde_json::from_str::<SessionChange>(
            r#"{"path":"a","kind":"binary-overlay","bytes":[256]}"#
        )
        .is_err());
        assert!(serde_json::from_str::<SessionChange>(
            r#"{"path":"a","kind":"binary-overlay","bytes":[-1]}"#
        )
        .is_err());
    }
}

#[cfg(test)]
mod world_transport_tests {
    use super::*;

    #[test]
    fn metadata_and_empty_dimension_preserve_nulls_and_lossless_seed() {
        let metadata = WorldMetadata {
            random_seed: Some("9223372036854775807".into()),
            ..WorldMetadata::default()
        };
        let encoded = serde_json::to_value(metadata).unwrap();
        assert_eq!(encoded["randomSeed"], "9223372036854775807");
        assert!(encoded["levelDatName"].is_null());
        assert!(encoded["storageVersion"].is_null());
        assert_eq!(encoded["hasLevelDat"], false);
        let descriptor = WorldDimensionDescriptor {
            column_count: 0,
            min_x: None,
            max_x: None,
            min_z: None,
            max_z: None,
            anchor_x: None,
            anchor_z: None,
        };
        let encoded = serde_json::to_value(descriptor).unwrap();
        assert_eq!(encoded["columnCount"], 0);
        for field in ["minX", "maxX", "minZ", "maxZ", "anchorX", "anchorZ"] {
            assert!(encoded.as_object().unwrap().contains_key(field));
            assert!(encoded[field].is_null());
        }
    }

    #[test]
    fn region_mask_and_palette_index_keep_u16_bounds() {
        let encoded = serde_json::to_value(WorldRegionOccupancy {
            region_x: -1,
            region_z: 2,
            column_mask: u16::MAX,
        })
        .unwrap();
        assert_eq!(encoded["columnMask"], 65535);
        assert!(
            serde_json::from_value::<WorldRegionOccupancy>(serde_json::json!({
                "regionX": 0, "regionZ": 0, "columnMask": 65536,
            }))
            .is_err()
        );
        assert!(
            serde_json::from_value::<WorldBlockEditInput>(serde_json::json!({
                "x": 0, "y": 0, "z": 0, "paletteIndex": 65536,
            }))
            .is_err()
        );
    }

    #[cfg(unix)]
    #[test]
    fn path_payloads_preserve_non_utf8_serialization_failure() {
        use std::os::unix::ffi::OsStringExt;
        let path = std::path::PathBuf::from(std::ffi::OsString::from_vec(vec![0xff]));
        assert!(serde_json::to_value(WorldEntry {
            name: "world".into(),
            path,
            display_name: None,
            belongs_to_project: None,
            edition: None,
        })
        .is_err());
    }
}

#[cfg(test)]
mod structure_transport_tests {
    use super::*;

    #[test]
    fn face_labels_and_binary_discriminants_remain_stable() {
        let faces = [
            FaceDirection::West,
            FaceDirection::East,
            FaceDirection::Down,
            FaceDirection::Up,
            FaceDirection::North,
            FaceDirection::South,
        ];
        for (index, (face, label)) in faces
            .into_iter()
            .zip(["west", "east", "down", "up", "north", "south"])
            .enumerate()
        {
            assert_eq!(face as usize, index);
            assert_eq!(serde_json::to_value(face).unwrap(), label);
        }
    }

    #[test]
    fn structure_inputs_preserve_layer_and_block_defaults() {
        let edit: StructureEditInput = serde_json::from_value(serde_json::json!({
            "x": 0, "y": 1, "z": 2, "paletteIndex": -1,
        }))
        .unwrap();
        assert_eq!(edit.layer, StructureLayer::Primary);
        assert!(edit.block.is_none());
        let create: StructureCreateRequest = serde_json::from_value(serde_json::json!({
            "size": [1, 2, 3], "initialBlock": {"name": "minecraft:stone"},
        }))
        .unwrap();
        assert!(create.initial_block.as_ref().unwrap().states.is_empty());
        assert_eq!(create.initial_block.unwrap().version, 0);
        assert!(
            serde_json::from_value::<StructureEditInput>(serde_json::json!({
                "x": -1, "y": 0, "z": 0, "paletteIndex": 0,
            }))
            .is_err()
        );
    }
}

#[cfg(test)]
mod jigsaw_transport_tests {
    use super::*;

    #[test]
    fn jigsaw_request_defaults_and_seed_bounds() {
        let base = serde_json::json!({
            "sessionId": "lsp-1", "sourcePath": "BP/worldgen/root.json"
        });
        let request: JigsawPreviewRequest = serde_json::from_value(base.clone()).unwrap();
        assert_eq!(request.seed, 0);
        assert_eq!(request.max_depth, None);
        for invalid in [serde_json::json!(-1), serde_json::json!(4294967296_u64)] {
            let mut value = base.clone();
            value["seed"] = invalid;
            assert!(serde_json::from_value::<JigsawPreviewRequest>(value).is_err());
        }
    }

    #[test]
    fn jigsaw_diagnostics_preserve_labels_and_reject_unknown_severity() {
        let diagnostic = JigsawPackDiagnostic {
            severity: JigsawDiagnosticSeverity::Warning,
            path: "BP/root.json".into(),
            message: "missing pool".into(),
        };
        let value = serde_json::to_value(&diagnostic).unwrap();
        assert_eq!(value["severity"], "warning");
        assert_eq!(
            serde_json::from_value::<JigsawPackDiagnostic>(value.clone()).unwrap(),
            diagnostic
        );
        let mut invalid = value;
        invalid["severity"] = serde_json::json!("fatal");
        assert!(serde_json::from_value::<JigsawPackDiagnostic>(invalid).is_err());
    }

    #[test]
    fn jigsaw_result_preserves_compact_preview_and_numeric_seed() {
        let result = JigsawPreviewResult {
            preview: serde_json::json!({"quads": []}),
            diagnostics: vec![],
            piece_count: 3,
            seed: u64::from(u32::MAX),
            structure_path: Some("BP/worldgen/structures/demo.json".into()),
            structure: Blob::default(),
            pieces: vec![],
            connectors: vec![],
            related_paths: vec![],
            graph: None,
            error: None,
        };
        let value = serde_json::to_value(&result).unwrap();
        assert_eq!(value["pieceCount"], 3);
        assert_eq!(value["seed"].as_u64(), Some(u64::from(u32::MAX)));
        let decoded: JigsawPreviewResult<serde_json::Value> =
            serde_json::from_value(value).unwrap();
        assert_eq!(decoded.preview, result.preview);
        assert_eq!(decoded.seed, result.seed);
        assert_eq!(decoded.structure_path, result.structure_path);
    }
}

#[cfg(test)]
mod world_label_tests {
    use super::*;

    #[test]
    fn dimension_wire_preserves_named_and_custom_labels() {
        for (dimension, value) in [
            (
                WorldDimensionWire::Overworld,
                serde_json::json!("Overworld"),
            ),
            (WorldDimensionWire::Nether, serde_json::json!("Nether")),
            (WorldDimensionWire::TheEnd, serde_json::json!("TheEnd")),
            (
                WorldDimensionWire::Custom(-42),
                serde_json::json!({"Custom": -42}),
            ),
        ] {
            assert_eq!(serde_json::to_value(dimension).unwrap(), value);
            assert_eq!(
                serde_json::from_value::<WorldDimensionWire>(value).unwrap(),
                dimension
            );
        }
        assert!(serde_json::from_value::<WorldDimensionWire>(
            serde_json::json!({"Custom": 2147483648_i64})
        )
        .is_err());
    }

    #[test]
    fn generator_labels_round_trip() {
        for (label, generator) in [
            ("void", WorldGenerator::Void),
            ("superflat", WorldGenerator::Superflat),
        ] {
            assert_eq!(
                serde_json::to_value(generator).unwrap(),
                serde_json::json!(label)
            );
            assert_eq!(
                serde_json::from_value::<WorldGenerator>(serde_json::json!(label)).unwrap(),
                generator
            );
        }
    }
}

#[cfg(test)]
mod world_catalog_transport_tests {
    use super::*;

    #[test]
    fn blocks_preserve_null_textures_and_empty_faces() {
        let block: WorldBlockDefinition = serde_json::from_value(serde_json::json!({
            "identifier": "minecraft:stone", "texture": null, "faceTextures": {},
            "source": "vanilla", "supported": false,
        }))
        .unwrap();
        assert!(block.face_textures.is_empty());
        let value = serde_json::to_value(block).unwrap();
        assert!(value.get("texture").unwrap().is_null());
        assert_eq!(value["faceTextures"], serde_json::json!({}));
        assert_eq!(value["source"], "vanilla");
    }

    #[test]
    fn catalog_serialization_preserves_insertion_order_and_override_position() {
        let mut library = WorldBlockLibrary::default();
        library.textures.insert("z-first".into(), "original".into());
        library.textures.insert("a-second".into(), "second".into());
        library.textures.insert("z-first".into(), "override".into());
        let encoded = serde_json::to_string(&library).unwrap();
        assert!(encoded.find("z-first").unwrap() < encoded.find("a-second").unwrap());
        let decoded: WorldBlockLibrary = serde_json::from_str(&encoded).unwrap();
        assert_eq!(
            decoded
                .textures
                .keys()
                .map(String::as_str)
                .collect::<Vec<_>>(),
            ["z-first", "a-second"]
        );
        assert_eq!(decoded.textures["z-first"], "override");
    }
}

#[cfg(test)]
mod compact_preview_transport_tests {
    use super::*;

    fn preview() -> StructurePreviewWire<BlockDefinition> {
        StructurePreviewWire {
            size: McStructureSize { x: 1, y: 1, z: 1 },
            palette: vec![BlockDefinition {
                name: "minecraft:air".into(),
                states: Default::default(),
                version: 0,
                palette_nbt: None,
            }],
            pick_blocks: vec![],
            secondary_pick_blocks: vec![],
            quads: vec![],
            secondary_quads: vec![],
            primary_block_indices: vec![0],
            secondary_block_indices: vec![-1],
            entities: vec![],
        }
    }

    #[test]
    fn compact_json_roundtrips_fields_omitted_by_serialization() {
        let value = serde_json::to_value(preview()).unwrap();
        for field in [
            "secondaryPickBlocks",
            "secondaryQuads",
            "secondaryBlockIndices",
            "entities",
        ] {
            assert!(value.get(field).is_none());
        }
        let decoded: StructurePreviewWire<BlockDefinition> = serde_json::from_value(value).unwrap();
        assert!(decoded.secondary_pick_blocks.is_empty());
        assert!(decoded.secondary_quads.is_empty());
        assert!(decoded.secondary_block_indices.is_empty());
        assert!(decoded.entities.is_empty());
        assert_eq!(decoded.primary_block_indices, [0]);
    }

    #[test]
    fn compact_json_retains_populated_secondary_layer() {
        let mut wire = preview();
        wire.secondary_block_indices = vec![3];
        wire.secondary_pick_blocks.push(StructurePickBlock {
            x: 0,
            y: 0,
            z: 0,
            palette_index: 3,
        });
        let value = serde_json::to_value(wire).unwrap();
        assert_eq!(value["secondaryBlockIndices"], serde_json::json!([3]));
        let decoded: StructurePreviewWire<BlockDefinition> = serde_json::from_value(value).unwrap();
        assert_eq!(decoded.secondary_block_indices, [3]);
        assert_eq!(decoded.secondary_pick_blocks[0].palette_index, 3);
    }
}

#[cfg(test)]
mod world_batch_request_tests {
    use super::*;

    #[test]
    fn preview_requests_default_dimension_and_generation() {
        let chunks: WorldChunkRequest =
            serde_json::from_value(serde_json::json!({"chunks": [[-1, 2]]})).unwrap();
        assert_eq!(chunks.chunks, [[-1, 2]]);
        assert_eq!(chunks.dimension, None);
        assert_eq!(chunks.generation, 0);
        let regions: WorldRegionRequest =
            serde_json::from_value(serde_json::json!({"regions": [], "dimension": null})).unwrap();
        assert_eq!(regions.dimension, None);
        assert_eq!(regions.generation, 0);
    }

    #[test]
    fn occupancy_requests_preserve_center_and_radius_bounds() {
        let request: WorldRegionOccupancyRequest =
            serde_json::from_value(serde_json::json!({"centerX": -1, "centerZ": 2, "radius": 16}))
                .unwrap();
        assert_eq!(
            (
                request.center_x,
                request.center_z,
                request.radius,
                request.dimension
            ),
            (-1, 2, 16, None)
        );
        for value in [
            serde_json::json!({"centerX": 2147483648_i64, "centerZ": 0, "radius": 1}),
            serde_json::json!({"centerX": 0, "centerZ": 0, "radius": -1}),
            serde_json::json!({"centerX": 0, "centerZ": 0, "radius": 4294967296_u64}),
            serde_json::json!({"centerX": 0, "centerZ": 0}),
        ] {
            assert!(serde_json::from_value::<WorldRegionOccupancyRequest>(value).is_err());
        }
    }

    #[test]
    fn preview_requests_keep_coordinate_dimension_and_generation_bounds() {
        for value in [
            serde_json::json!({"chunks": [[2147483648_i64, 0]]}),
            serde_json::json!({"chunks": [[0, 0]], "dimension": 2147483648_i64}),
            serde_json::json!({"chunks": [[0, 0]], "generation": -1}),
            serde_json::json!({"chunks": [[0, 0]], "generation": null}),
            serde_json::json!({"chunks": [[0, 0, 0]]}),
        ] {
            assert!(serde_json::from_value::<WorldChunkRequest>(value).is_err());
        }
    }
}

#[cfg(test)]
mod lsp_transport_tests {
    use super::*;
    #[test]
    fn lsp_input_omissions_and_nulls_keep_deletion_and_revision_semantics() {
        let removed: WorkspaceFileChange =
            serde_json::from_value(serde_json::json!({"path":"BP/entity.json"})).unwrap();
        assert!(removed.source.is_none() && removed.revision.is_none());
        let removed: WorkspaceFileChange = serde_json::from_value(
            serde_json::json!({"path":"BP/entity.json","source":null,"revision":null}),
        )
        .unwrap();
        assert!(removed.source.is_none() && removed.revision.is_none());
        let seeded: LspWorkspaceSnapshot = serde_json::from_value(serde_json::json!({"rootUri":"file:///project","configSource":"{}","files":[{"path":"BP/entity.json","source":"{}"}]})).unwrap();
        assert_eq!(seeded.revision, 0);
        assert_eq!(
            serde_json::from_value::<LspWorkspaceSnapshot>(serde_json::to_value(&seeded).unwrap())
                .unwrap(),
            seeded
        );
        assert!(serde_json::from_value::<WorkspaceFileChange>(
            serde_json::json!({"path":"a","revision":-1})
        )
        .is_err());
        assert!(serde_json::from_value::<LspWorkspaceSnapshot>(
            serde_json::json!({"rootUri":"x","configSource":"{}","files":[],"revision":null})
        )
        .is_err());
    }
}

#[cfg(test)]
mod export_request_tests {
    use super::*;

    #[test]
    fn export_requests_name_their_format_and_reject_unknown_fields() {
        let request = Request::Build(BuildRequest::Export(ExportRequest {
            path: "/project".into(),
            format: Some(ExportFormat::Mcpack),
            packs: Some(vec!["behaviorPack".into()]),
            ..ExportRequest::default()
        }));
        let wire = serde_json::to_value(request).unwrap();
        assert_eq!(wire["domain"], "build");
        assert_eq!(wire["request"]["type"], "export");
        assert_eq!(wire["request"]["format"], "mcpack");
        assert!(serde_json::from_value::<ExportRequest>(
            serde_json::json!({"path":"/project","format":"typo"})
        )
        .is_err());
        assert!(serde_json::from_value::<ExportRequest>(
            serde_json::json!({"path":"/project","worldFormat":"mcworld"})
        )
        .is_err());
    }
}

#[cfg(test)]
mod search_supersession_tests {
    #[test]
    fn search_supersession_is_opt_in_and_preserved_on_the_wire() {
        let mut wire =
            serde_json::json!({"sessionId":"search", "overlays":[], "query":{"pattern":"needle"}});
        let independent: super::SearchSessionRequest =
            serde_json::from_value(wire.clone()).unwrap();
        assert_eq!(independent.supersede, None);
        assert_eq!(independent.supersede_generation, None);
        wire["supersede"] = true.into();
        wire["supersedeGeneration"] = 2.into();
        let interactive: super::SearchSessionRequest = serde_json::from_value(wire).unwrap();
        assert_eq!(interactive.supersede, Some(true));
        assert_eq!(interactive.supersede_generation, Some(2));
        assert_eq!(
            serde_json::to_value(interactive).unwrap()["supersede"],
            true
        );
    }
}

#[cfg(test)]
mod editor_model_transport_tests {
    use super::*;

    #[test]
    fn typed_editor_models_round_trip_omitted_metadata_and_typed_values() {
        use salp_editor_types::{BedrockSchemaProperty, BedrockSchemaValue};
        let model = JsonEditorModel {
            file_type: Some("entity".into()),
            pointer: String::new(),
            properties: vec![BedrockSchemaProperty {
                name: "enabled".into(),
                value_options: vec![BedrockSchemaValue {
                    value: serde_json::json!(false),
                    description: None,
                }],
                ..Default::default()
            }],
            allows_dynamic_properties: false,
            dynamic_properties: None,
            valid: true,
            diagnostics: vec![],
            truncated: false,
        };
        let result = LanguageQueryResult::JsonEditorModels {
            models: vec![Some(std::sync::Arc::new(model.clone())), None],
            shapes: vec![],
        };
        let wire = serde_json::to_value(result).unwrap();
        assert!(wire.get("shapes").is_none());
        assert!(wire["models"][0].get("truncated").is_none());
        assert!(wire["models"][0]["properties"][0]
            .get("constraints")
            .is_none());
        let LanguageQueryResult::JsonEditorModels { models, .. } =
            serde_json::from_value(wire).unwrap()
        else {
            panic!("expected editor models");
        };
        assert_eq!(models[0].as_deref(), Some(&model));
        assert!(models[1].is_none());
    }
}
