//! Extensions: those that apply to a project, the registry and its installs.

use super::*;

/// Where an extension comes from.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub enum ExtensionSource {
    /// `salp/extensions/<id>/` in the project.
    Project,
    /// `salp.extensions` in `config.json`.
    Listed,
    /// Installed for all projects.
    Global,
}

/// An extension that applies to the project.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct ExtensionInfo {
    pub id: String,
    pub source: ExtensionSource,
    pub name: String,
    pub version: String,
    pub description: Option<String>,
    /// Name of an icon that Salp has.
    pub icon: Option<String>,
    /// The kinds of its contributions, such as `loaders`.
    pub contributes: Vec<String>,
    /// The user's answer whether the project may run it, if they gave one.
    pub trusted: Option<bool>,
    /// It has code that doesn't run without an answer.
    pub needs_trust: bool,
    /// Its `contributes.languages`.
    pub languages: Vec<JsonDocument>,
    pub themes: Vec<ExtensionTheme>,
    /// Problems of the manifest and themes.
    pub errors: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct ExtensionTheme {
    pub id: String,
    pub label: String,
    pub document: JsonDocument,
}

/// An extension to download before the project can use it: one that
/// `config.json` lists, or an installed one built for another Salp.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct MissingExtension {
    pub id: String,
    pub version: String,
    pub source: ExtensionSource,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct ExtensionList {
    pub extensions: Vec<ExtensionInfo>,
    pub missing: Vec<MissingExtension>,
    /// The version of each extension that is installed for all projects.
    #[cfg_attr(feature = "typescript", ts(type = "Record<string, string>"))]
    pub global: BTreeMap<String, String>,
    /// Scripts of the project wait for an answer on this host.
    pub scripts_need_trust: bool,
    /// The answer for the project's own generator scripts and plugins.
    pub scripts_trusted: Option<bool>,
    /// The user has read that extensions run code.
    pub notice_accepted: bool,
}

/// An extension in the registry, at its newest version.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct RegistryExtension {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub description: String,
    pub author: String,
    #[serde(default)]
    pub categories: Vec<String>,
    pub version: String,
    /// Where its icon is, for [`ExtensionRequest::Icon`].
    #[serde(default)]
    pub icon: Option<String>,
    #[serde(default)]
    pub contributes: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct ExtensionDetails {
    pub license: String,
    pub repository: Option<String>,
    /// Markdown.
    pub readme: String,
    /// Newest first.
    pub versions: Vec<ExtensionVersion>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct ExtensionVersion {
    pub version: String,
    /// The oldest Salp it works with.
    pub salp: Option<String>,
    /// Bytes to download, or `None` if this Salp can't use the version.
    #[cfg_attr(feature = "typescript", ts(type = "number | null"))]
    pub size: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum ExtensionRequest {
    /// The extensions of a project, or those for all projects.
    List {
        #[serde(default)]
        #[cfg_attr(feature = "typescript", ts(optional = nullable))]
        root_path: Option<String>,
    },
    /// What the registry has. Without `refresh`, a copy of the last day is enough.
    Catalog {
        #[serde(default)]
        refresh: bool,
    },
    Details {
        id: String,
    },
    /// An icon from the catalog.
    Icon {
        url: String,
    },
    /// Download an extension. `config.json` stays as it is.
    Install {
        id: String,
        /// The newest one that this Salp can use, if not given.
        #[serde(default)]
        #[cfg_attr(feature = "typescript", ts(optional = nullable))]
        version: Option<String>,
        /// Use this version in all projects that don't say otherwise.
        #[serde(default)]
        for_all_projects: bool,
        /// Trust it in this project, as the user chose it there.
        #[serde(default)]
        #[cfg_attr(feature = "typescript", ts(optional = nullable))]
        root_path: Option<String>,
    },
    /// Delete all versions of an extension from this computer.
    Remove {
        id: String,
    },
    /// Record what the user allows a project to run. Answers that aren't
    /// given stay as they are.
    Trust {
        root_path: String,
        /// Extensions in the project's folder.
        #[serde(default)]
        #[cfg_attr(feature = "typescript", ts(type = "Record<string, boolean>"))]
        local: BTreeMap<String, bool>,
        /// Extensions that `config.json` lists.
        #[serde(default)]
        #[cfg_attr(feature = "typescript", ts(type = "Record<string, boolean>"))]
        listed: BTreeMap<String, bool>,
        /// The project's own generator scripts and plugins.
        #[serde(default)]
        #[cfg_attr(feature = "typescript", ts(optional = nullable))]
        scripts: Option<bool>,
    },
    /// The user has read that extensions run code.
    AcceptNotice,
    /// The UI module of a trusted extension.
    Ui {
        id: String,
        #[serde(default)]
        #[cfg_attr(feature = "typescript", ts(optional = nullable))]
        root_path: Option<String>,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum ExtensionResponse {
    List(ExtensionList),
    Catalog {
        extensions: Vec<RegistryExtension>,
        /// The registry couldn't be reached, so this is an older copy.
        stale: bool,
    },
    Details(ExtensionDetails),
    Icon {
        svg: String,
    },
    Installed {
        version: String,
    },
    Empty,
    Ui {
        source: String,
    },
}
