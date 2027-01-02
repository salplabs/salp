//! Build transport contracts.

use super::*;

/// Identity of a retained build session. Other service domains use separate IDs.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Hash)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(transparent)]
pub struct BuildSessionId(String);

impl From<String> for BuildSessionId {
    fn from(value: String) -> Self {
        Self(value)
    }
}

impl From<&str> for BuildSessionId {
    fn from(value: &str) -> Self {
        Self(value.to_owned())
    }
}

impl std::fmt::Display for BuildSessionId {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct BuildSessionRequest {
    pub session_id: BuildSessionId,
}

/// Run a build of a session.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct BuildRunRequest {
    pub session_id: BuildSessionId,
    /// Build from the changes a saved-only session was told about instead of
    /// rereading the project. The first build and one after missed file events
    /// reread it anyway.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typescript", ts(optional))]
    pub tracked: Option<bool>,
    /// Start over like `salp build --no-cache`: reload configuration and
    /// extensions, evaluate the whole project and write every output again.
    /// Wins over `tracked`. Later builds are incremental again.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typescript", ts(optional))]
    pub full: Option<bool>,
}

impl From<BuildSessionId> for BuildRunRequest {
    fn from(session_id: BuildSessionId) -> Self {
        Self {
            session_id,
            tracked: None,
            full: None,
        }
    }
}

/// Start or stop following the file system for a session.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct BuildWatchRequest {
    pub session_id: BuildSessionId,
    pub enabled: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct BuildSessionOpenRequest {
    pub path: String,
    /// Project-relative configuration file; defaults to config.json.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typescript", ts(optional))]
    pub config_path: Option<String>,
    pub options: BuildOptions,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct BuildSessionChangesRequest {
    pub session_id: BuildSessionId,
    pub changes: Vec<SessionChange>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct BuildSessionOpened {
    pub session_id: BuildSessionId,
}

/// Archive formats an export writes.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(rename_all = "lowercase")]
pub enum ExportFormat {
    /// The selected packs in one archive.
    Mcaddon,
    /// One archive per selected pack.
    Mcpack,
    /// A playable world with the built packs.
    Mcworld,
    /// A world template with the built packs.
    Mctemplate,
}

impl ExportFormat {
    pub fn extension(self) -> &'static str {
        match self {
            Self::Mcaddon => "mcaddon",
            Self::Mcpack => "mcpack",
            Self::Mcworld => "mcworld",
            Self::Mctemplate => "mctemplate",
        }
    }

    pub fn is_world(self) -> bool {
        matches!(self, Self::Mcworld | Self::Mctemplate)
    }
}

/// The export channel a profile, one of its exports or a request chooses.
/// Written as a name, or as `false` for none, which also turns off an
/// inherited channel.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[cfg_attr(feature = "typescript", ts(type = "string | false"))]
pub enum ExportChannel {
    /// Packs keep the UUIDs and versions of their manifests.
    Off,
    /// Packs get UUIDs of the channel's own, and a higher version with every
    /// changed export.
    Named(String),
}

impl ExportChannel {
    pub fn name(&self) -> Option<&str> {
        match self {
            Self::Off => None,
            Self::Named(name) => Some(name),
        }
    }
}

impl From<&str> for ExportChannel {
    fn from(name: &str) -> Self {
        Self::Named(name.to_owned())
    }
}

impl Serialize for ExportChannel {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        match self {
            Self::Off => serializer.serialize_bool(false),
            Self::Named(name) => serializer.serialize_str(name),
        }
    }
}

impl<'de> Deserialize<'de> for ExportChannel {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct Visitor;
        impl serde::de::Visitor<'_> for Visitor {
            type Value = ExportChannel;

            fn expecting(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
                f.write_str("the name of a channel, or false for none")
            }

            fn visit_bool<E: serde::de::Error>(self, value: bool) -> Result<Self::Value, E> {
                match value {
                    false => Ok(ExportChannel::Off),
                    true => Err(E::invalid_value(serde::de::Unexpected::Bool(true), &self)),
                }
            }

            fn visit_str<E: serde::de::Error>(self, value: &str) -> Result<Self::Value, E> {
                Ok(value.into())
            }
        }
        deserializer.deserialize_any(Visitor)
    }
}

/// Build the project into memory and package it, without publishing to any
/// target. Unset fields come from the profile's `export` section, then from
/// the defaults: `mcaddon`, every pack, no channel. Without an `item`
/// or a `format`, every export of the profile is made from one build.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ExportRequest {
    pub path: String,
    /// The project config file, relative to `path`; `config.json` when unset.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typescript", ts(optional))]
    pub config_path: Option<String>,
    /// Build profile; `release` when unset.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typescript", ts(optional))]
    pub profile: Option<String>,
    /// Overrides the profile's compile mode.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typescript", ts(optional))]
    pub mode: Option<BuildMode>,
    /// Make only the profile's export of this format.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typescript", ts(optional))]
    pub format: Option<ExportFormat>,
    /// Ids from `packs`, for `mcaddon` and `mcpack`. A selected pack's
    /// dependencies on other project packs must be selected too.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typescript", ts(optional))]
    pub packs: Option<Vec<String>>,
    /// Project-relative world directory, or an absolute path of an installed
    /// world, for `mcworld` and `mctemplate`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typescript", ts(optional))]
    pub world_path: Option<String>,
    /// Instead of the channel of the profile and its exports.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typescript", ts(optional))]
    pub channel: Option<ExportChannel>,
    /// The archives are for a test device, which only installs a build whose
    /// version rose: exports without a channel go on `dev`.
    #[serde(default)]
    #[cfg_attr(feature = "typescript", ts(optional, as = "Option<bool>"))]
    pub for_device: bool,
    /// Lowest version to allocate on a channel; versions still always advance.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typescript", ts(optional))]
    pub min_version: Option<[u32; 3]>,
    /// Make only this one of the profile's exports.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typescript", ts(optional))]
    pub item: Option<u32>,
    /// Label appended to pack names, such as `dev`; the profile's when
    /// unset, none when empty.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typescript", ts(optional))]
    pub label: Option<String>,
    /// Fail when the build reports warnings; the profile's setting when unset.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typescript", ts(optional))]
    pub strict: Option<bool>,
    /// Export an open build session's sources, unsaved edits included,
    /// instead of the saved files.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typescript", ts(optional))]
    pub session_id: Option<BuildSessionId>,
    /// Browser hosts: the version history to allocate from. Persist the returned
    /// ledger under an exclusive lock before delivering any archive.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typescript", ts(optional))]
    pub export_ledger: Option<String>,
}

/// What an export packaged: archive sizes, each pack's contents, the largest
/// files and anything worth a look before sharing.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct ExportReport {
    pub archives: Vec<ExportArchiveReport>,
    pub packs: Vec<ExportPackReport>,
    /// The largest files, largest first.
    pub largest: Vec<ExportFileReport>,
    pub warnings: Vec<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct ExportArchiveReport {
    pub name: String,
    /// Compressed size.
    #[cfg_attr(feature = "typescript", ts(type = "number"))]
    pub bytes: u64,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct ExportPackReport {
    /// The pack's id in `config.json`, or `world` for a world's own files.
    pub id: String,
    pub files: u32,
    /// Uncompressed size.
    #[cfg_attr(feature = "typescript", ts(type = "number"))]
    pub bytes: u64,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct ExportFileReport {
    pub path: String,
    #[cfg_attr(feature = "typescript", ts(type = "number"))]
    pub bytes: u64,
}

/// One archive of an export, named for saving.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct ExportedArchive {
    /// File name, such as `demo-dev-v1_0_3.mcaddon` or `demo-dev-bp-v1_0_3.mcpack`.
    pub name: String,
    #[cfg_attr(feature = "typescript", ts(type = "Uint8Array"))]
    pub bytes: Blob,
}

/// One export of a profile, packaged.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct ExportedItem {
    /// One archive, or one per pack for `mcpack`.
    pub archives: Vec<ExportedArchive>,
    /// What went into the archives.
    pub report: ExportReport,
    pub format: ExportFormat,
    /// The label the packs carry, such as `dev`, which archive names include.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typescript", ts(optional))]
    pub label: Option<String>,
    /// The packs' version; the highest one for packs that keep their own.
    /// Unset when a manifest that keeps its version has none to read.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typescript", ts(optional))]
    pub version: Option<[u32; 3]>,
    /// The packs keep their manifests' version, and differ from the last export
    /// that had it. Minecraft doesn't update an installed pack to them.
    pub version_reused: bool,
    /// Unset when the packs keep the UUIDs and versions of their manifests.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typescript", ts(optional))]
    pub export_allocation: Option<ExportAllocation>,
}

/// What an export request made: the project is built once and packaged for
/// each export.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct ExportResult {
    pub stats: BuildStats,
    /// In the order of the profile's `export` list; one when the request named
    /// an `item` or a `format`.
    pub exports: Vec<ExportedItem>,
    /// Browser authority state after the last export; persist it under the
    /// caller's exclusive lock before any download or share. Never embed it in
    /// archives.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typescript", ts(optional))]
    pub export_ledger: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct ExportIdentity {
    pub channel: String,
    pub version: [u32; 3],
}

/// Durable allocation evidence embedded in every versioned export copy.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct ExportAllocation {
    pub identity: ExportIdentity,
    pub authority: String,
    pub label: String,
    pub project: String,
    pub authored_version: [u32; 3],
    #[cfg_attr(feature = "typescript", ts(type = "number"))]
    pub sequence: u64,
    /// Digest of the archive's entries before versioning; equal entries keep a version.
    pub source_digest: String,
}

/// Read-only dependencies from the last successful saved build. Stale or cold
/// sessions return no nodes and never start a build to answer this query.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct BuildDependencyGraph {
    pub built: bool,
    pub current: bool,
    pub nodes: Vec<BuildDependencyNode>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct BuildDependencyNode {
    pub path: String,
    pub imports: Vec<String>,
    /// The generator script that emitted this module, a project path.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typescript", ts(optional))]
    pub generated_by: Option<String>,
    /// The finalizer run that wrote this file, `<finalizer>@<pack>`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typescript", ts(optional))]
    pub finalized_by: Option<String>,
}

/// Host features use the same wire types on desktop and in the browser.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct SalpCapabilities {
    pub version: String,
    pub build: bool,
    pub session: bool,
    pub lsp: bool,
    pub file_system_access_required: bool,
    pub modes: Vec<BuildMode>,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(rename_all = "lowercase")]
pub enum BuildMode {
    Debug,
    Production,
}

/// Session open / build options shared by native and browser hosts.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct BuildOptions {
    /// Compile saved project files; editor overlays remain outside build state.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typescript", ts(optional))]
    pub saved_only: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typescript", ts(optional))]
    pub mode: Option<BuildMode>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typescript", ts(optional))]
    pub strict: Option<bool>,
    /// Build profile; when unset, `release` for production mode and `dev` otherwise.
    /// `mode`, `strict` and `targets` override its fields.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typescript", ts(optional))]
    pub profile: Option<String>,
    /// Target names or folders replacing the profile's targets.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typescript", ts(optional))]
    pub targets: Option<Vec<String>>,
    /// Collect per-phase timings.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typescript", ts(optional))]
    pub timings: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typescript", ts(optional))]
    pub no_cache: Option<bool>,
    /// Packs that may replace destination packs Salp didn't write:
    /// `pack`, `pack@destination`, `*` or `*@destination`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typescript", ts(optional))]
    pub overwrite: Option<Vec<String>>,
    /// When true, the session keeps pack outputs in memory (CLI `salp dev`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typescript", ts(optional))]
    pub memory_outputs: Option<bool>,
}

/// Build result counts and the source revision captured at build entry.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct BuildStats {
    pub files_written: usize,
    pub files_cached: usize,
    pub files_rebuilt: usize,
    pub files_discovered: usize,
    pub files_omitted: usize,
    pub files_pruned: usize,
    pub artifact_hits: usize,
    pub artifact_misses: usize,
    #[cfg_attr(feature = "typescript", ts(type = "number"))]
    pub input_revision: u64,
    pub warnings: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(
        feature = "typescript",
        ts(type = "Record<string, unknown> | null", optional)
    )]
    pub profile: Option<serde_json::Value>,
    /// What a committed build changed in each destination.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    #[cfg_attr(
        feature = "typescript",
        ts(as = "Option<Vec<PublishedDestination>>", optional)
    )]
    pub published: Vec<PublishedDestination>,
    /// Extensions that the build needed and that are installed on this
    /// computer, but missing from `config.json`.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    #[cfg_attr(feature = "typescript", ts(as = "Option<Vec<String>>", optional))]
    pub unlisted_extensions: Vec<String>,
}

/// Files one build wrote to and removed from one destination.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct PublishedDestination {
    /// `project`, `minecraft`, `minecraftPreview` or `bds`.
    pub id: String,
    /// The folder packs went to.
    pub root: String,
    /// The named target isn't available here, so packs went to the fallback folder.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    #[cfg_attr(feature = "typescript", ts(as = "Option<bool>", optional))]
    pub fallback: bool,
    pub files_written: usize,
    pub files_removed: usize,
    /// Paths written, relative to `root`; at most [`PUBLISHED_PATHS`].
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    #[cfg_attr(feature = "typescript", ts(as = "Option<Vec<String>>", optional))]
    pub written: Vec<String>,
    /// Paths removed, relative to `root`; at most [`PUBLISHED_PATHS`].
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    #[cfg_attr(feature = "typescript", ts(as = "Option<Vec<String>>", optional))]
    pub removed: Vec<String>,
    /// What a game running from this destination needs to pick up the
    /// changes; unset when it needs nothing.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typescript", ts(optional))]
    pub reload: Option<PackReload>,
}

/// What a running game needs to pick up changed pack files, weakest first.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub enum PackReload {
    /// Only scripts and functions changed: Bedrock's `/reload` picks them up.
    Scripts,
    /// Other pack files changed: Minecraft must open its world again, a
    /// Dedicated Server restart.
    Packs,
}

wire_enum! {
    /// What a build does to the game running from where it published: Minecraft
    /// connected for live reload, or the Dedicated Server. Chosen per project.
    #[derive(Debug, Clone, Copy, Default, Serialize, Deserialize, PartialEq, Eq)]
    #[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
    #[serde(rename_all = "lowercase")]
    pub enum ReloadPolicy {
        /// `/reload` when that is enough; before anything that ends the
        /// session, the user is asked. Hosts that can't ask do as `Smart`.
        #[default]
        Ask,
        /// Whatever the changes need, as [`PackReload`] tells.
        Smart,
        /// Always `/reload`, even when the packs must load again.
        Reload,
        /// Always load the packs again.
        Restart,
        /// Leave the game alone until the user asks for a reload.
        Manual,
    }
}

impl ReloadPolicy {
    /// What to run after changes that need `need`; none leaves the game alone.
    pub fn reload(self, need: PackReload) -> Option<PackReload> {
        match self {
            Self::Ask => Some(need).filter(|need| *need == PackReload::Scripts),
            Self::Smart => Some(need),
            Self::Reload => Some(PackReload::Scripts),
            Self::Restart => Some(PackReload::Packs),
            Self::Manual => None,
        }
    }
}

/// What builds of one project reload on this computer, in Minecraft and on its
/// Dedicated Server unless that has its own choice.
#[derive(Debug, Clone, Copy, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", default)]
pub struct LiveReloadSettings {
    pub policy: ReloadPolicy,
}

/// Live reload in Minecraft on this computer, for one project.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct LiveReloadStatus {
    pub policy: ReloadPolicy,
    /// The connection to Minecraft; unset until something waits for it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typescript", ts(optional))]
    pub link: Option<MinecraftLinkState>,
    /// Games on this computer that builds reload, or that wait to be confirmed.
    pub minecraft: u32,
    /// Minecraft was asked to load its packs again and is still in its world.
    /// Paused in the background, it does that once its window is in front.
    pub reload_waits: bool,
    /// Builds changed what only opening the world again loads, and wait for the
    /// user to agree.
    pub needs_reload: bool,
    /// Salp can take Minecraft out of its world.
    pub can_leave: bool,
}

/// What a reload the user asked for does.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct AskedReload {
    pub reload: PackReload,
    /// It runs once the paused scripts continue.
    pub held: bool,
}

/// Where Minecraft on this computer connects to Salp. Minecraft saves it, so it
/// never changes. It isn't Minecraft's own default, 19144, which VS Code's
/// Minecraft debugger listens on.
pub const MINECRAFT_LINK_PORT: u16 = 19155;

/// Whether Minecraft's own settings connect its worlds to Salp.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub enum MinecraftSetup {
    Done,
    /// Salp can change them.
    Needed,
    /// Salp can too, but they connect to another debugger, such as VS Code's,
    /// which that replaces.
    OtherDebugger,
    /// Minecraft runs and would write its old settings back, so Salp changes
    /// them once it quits.
    Running,
    /// Salp found no settings, so the user changes them in the game.
    Unknown,
}

/// The connection Minecraft on this computer opens to Salp, which live reload
/// and the script debugger share.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub enum MinecraftLinkState {
    Waiting,
    Connected,
    /// Minecraft waits for its debugger passcode.
    PasscodeNeeded,
    /// Minecraft disconnected after the passcode it got.
    PasscodeWrong,
    /// Nothing shows that the project is tested in the open world, so builds
    /// leave it alone until the user reloads it once.
    ConfirmWorld,
    /// Another app holds the port; Salp keeps trying.
    PortInUse,
}

/// The most paths a [`PublishedDestination`] lists of each kind.
pub const PUBLISHED_PATHS: usize = 100;

/// Progress event emitted while a build or apply is running.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct BuildProgress {
    pub phase: String,
}

/// One-shot permit authorizing publication of prepared build outputs.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct CommitPermit {
    pub session: String,
    #[cfg_attr(feature = "typescript", ts(type = "number"))]
    pub revision: u64,
}
