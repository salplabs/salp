//! Bedrock Dedicated Server test-runtime contracts.
//!
//! One managed server instance exists per project. Native hosts run the stock
//! server binary directly; macOS hosts run it inside a lightweight Linux VM.

use super::*;

wire_enum! {
    /// Terrain generator for a new server test world.
    #[derive(Debug, Clone, Copy, Default, Serialize, Deserialize, PartialEq, Eq)]
    #[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
    #[serde(rename_all = "lowercase")]
    pub enum BdsWorldKind {
        #[default]
        Normal,
        Flat,
        Void,
    }
}

impl BdsWorldKind {
    pub fn parse(value: &str) -> Option<Self> {
        match value {
            "normal" | "default" | "infinite" => Some(Self::Normal),
            "flat" | "superflat" => Some(Self::Flat),
            "void" => Some(Self::Void),
            _ => None,
        }
    }
}

wire_enum! {
    #[derive(Debug, Clone, Copy, Default, Serialize, Deserialize, PartialEq, Eq)]
    #[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
    #[serde(rename_all = "lowercase")]
    pub enum BdsGameMode {
        Survival,
        #[default]
        Creative,
        Adventure,
    }
}

impl BdsGameMode {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Survival => "survival",
            Self::Creative => "creative",
            Self::Adventure => "adventure",
        }
    }
}

wire_enum! {
    #[derive(Debug, Clone, Copy, Default, Serialize, Deserialize, PartialEq, Eq)]
    #[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
    #[serde(rename_all = "lowercase")]
    pub enum BdsDifficulty {
        #[default]
        Peaceful,
        Easy,
        Normal,
        Hard,
    }
}

impl BdsDifficulty {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Peaceful => "peaceful",
            Self::Easy => "easy",
            Self::Normal => "normal",
            Self::Hard => "hard",
        }
    }
}

wire_enum! {
    #[derive(Debug, Clone, Copy, Default, Serialize, Deserialize, PartialEq, Eq)]
    #[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
    #[serde(rename_all = "lowercase")]
    pub enum BdsServerState {
        #[default]
        Stopped,
        Installing,
        Starting,
        Running,
        Stopping,
        Failed,
    }
}

wire_enum! {
    /// How this host executes the Linux or Windows server binary.
    #[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
    #[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
    #[serde(rename_all = "kebab-case")]
    pub enum BdsRuntimeKind {
        Native,
        VirtualMachine,
        Unsupported,
    }
}

/// Per-project server options persisted beside the managed instance.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase", default)]
pub struct BdsSettings {
    pub edition: MinecraftEdition,
    /// Exact server version; `None` follows the newest release of the edition.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typescript", ts(optional))]
    pub version: Option<String>,
    /// Folder name under the instance's `worlds/` directory.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typescript", ts(optional))]
    pub world: Option<String>,
    pub port: u16,
    pub game_mode: BdsGameMode,
    pub difficulty: BdsDifficulty,
    pub allow_cheats: bool,
    /// Grant every joining player operator permissions.
    pub operator_by_default: bool,
    /// Only admit players on the server's allow list. Off for test servers:
    /// BDS ships with it on, which refuses the developer's own joins by address.
    pub allow_list: bool,
    /// What builds do to the running server; `None` follows the project's
    /// choice, which also applies to Minecraft.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typescript", ts(optional))]
    pub reload_override: Option<ReloadPolicy>,
    /// Virtual machine memory on macOS hosts.
    pub vm_memory_gib: u32,
    /// Virtual machine CPU count on macOS hosts.
    pub vm_cpus: u32,
}

impl Default for BdsSettings {
    fn default() -> Self {
        Self {
            edition: MinecraftEdition::Stable,
            version: None,
            world: None,
            port: 19132,
            game_mode: BdsGameMode::Creative,
            difficulty: BdsDifficulty::Peaceful,
            allow_cheats: true,
            operator_by_default: true,
            allow_list: false,
            reload_override: None,
            vm_memory_gib: 4,
            vm_cpus: 2,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct BdsStatus {
    pub state: BdsServerState,
    pub runtime: BdsRuntimeKind,
    /// Host-specific setup hint, e.g. a loopback exemption on Windows.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typescript", ts(optional))]
    pub runtime_note: Option<String>,
    pub eula_accepted: bool,
    /// The host OS blocks Salp from reaching the server, so devices cannot
    /// join (macOS Local Network privacy).
    #[serde(default)]
    pub local_network_blocked: bool,
    /// Builds changed what only a restart loads, and wait for the user to agree.
    #[serde(default)]
    pub needs_restart: bool,
    /// Project whose server is currently managed by this host.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typescript", ts(optional))]
    pub project_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typescript", ts(optional))]
    pub instance_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typescript", ts(optional))]
    pub installed_version: Option<String>,
    /// The version the server runs, or is being prepared with while it
    /// starts; set before a download so a switch shows right away.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typescript", ts(optional))]
    pub version: Option<String>,
    pub edition: MinecraftEdition,
    /// A start found the server running another build than its profile pins
    /// and moves it there, still with the packs it had.
    #[serde(default)]
    pub moving: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typescript", ts(optional))]
    pub world: Option<String>,
    /// `host:port` endpoints other devices on this network can join.
    pub addresses: Vec<String>,
    /// Latest progress or failure message.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typescript", ts(optional))]
    pub message: Option<String>,
    #[cfg_attr(feature = "typescript", ts(type = "number"))]
    pub log_cursor: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct BdsVersions {
    pub edition: MinecraftEdition,
    /// Newest version Mojang publishes for the edition, when reachable.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typescript", ts(optional))]
    pub latest: Option<String>,
    /// Versions already downloaded on this machine, newest first.
    pub installed: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typescript", ts(optional))]
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct BdsWorld {
    /// Folder name under `worlds/`; also the server's `level-name`.
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typescript", ts(optional))]
    pub display_name: Option<String>,
    pub path: String,
    pub active: bool,
}

wire_enum! {
    #[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
    #[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
    #[serde(rename_all = "lowercase")]
    pub enum BdsWorldOrigin {
        Project,
        Minecraft,
    }
}

/// A world that can be copied into the server.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct BdsWorldSource {
    pub name: String,
    pub path: String,
    pub origin: BdsWorldOrigin,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct BdsWorlds {
    pub worlds: Vec<BdsWorld>,
    pub sources: Vec<BdsWorldSource>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct BdsLogLine {
    #[cfg_attr(feature = "typescript", ts(type = "number"))]
    pub seq: u64,
    pub text: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct BdsLogs {
    pub lines: Vec<BdsLogLine>,
    #[cfg_attr(feature = "typescript", ts(type = "number"))]
    pub cursor: u64,
}

wire_enum! {
    #[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
    #[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
    #[serde(rename_all = "lowercase")]
    pub enum BdsDeployAction {
        /// Nothing changed since the previous deploy.
        Unchanged,
        /// Files were copied; the server is not running.
        Staged,
        /// Files were copied and the server reloaded scripts and functions.
        Reloaded,
        /// Files were copied and the server restarted to load new pack shapes.
        Restarted,
        /// Files were copied; the reload policy leaves the server untouched.
        Copied,
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct BdsDeployResult {
    pub packs: Vec<String>,
    pub files_changed: usize,
    pub action: BdsDeployAction,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct BdsProjectRequest {
    pub project_path: String,
}

/// Start or restart a project's server.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct BdsStartRequest {
    pub project_path: String,
    /// Build profile whose `server` section pins the server's edition and
    /// version; `dev` when unset.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typescript", ts(optional))]
    pub profile: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct BdsUpdateSettingsRequest {
    pub project_path: String,
    pub settings: BdsSettings,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct BdsVersionsRequest {
    pub edition: MinecraftEdition,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct BdsCommandRequest {
    pub project_path: String,
    pub command: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct BdsLogsRequest {
    pub project_path: String,
    #[cfg_attr(feature = "typescript", ts(type = "number"))]
    pub cursor: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct BdsPushWorldRequest {
    pub project_path: String,
    /// Absolute path of a project or installed Minecraft world.
    pub source_path: String,
    /// Destination folder name; defaults to the source folder name.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typescript", ts(optional))]
    pub name: Option<String>,
    /// Replace an existing server world with the same name.
    #[serde(default)]
    pub replace: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct BdsCreateWorldRequest {
    pub project_path: String,
    pub name: String,
    pub kind: BdsWorldKind,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct BdsSelectWorldRequest {
    pub project_path: String,
    pub name: String,
}
