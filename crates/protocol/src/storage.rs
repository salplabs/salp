//! Files Salp keeps for itself, on this device or in a project, as removable
//! entries for Settings › Storage.
//!
//! [`StorageArea::info`] places every area: device files below the data root,
//! project files below `salp/.local/`, and the IDE's browser databases. Every entry
//! is one partition or one whole area.

use super::*;

wire_enum! {
    #[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
    #[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
    #[serde(rename_all = "camelCase")]
    pub enum StorageScope {
        /// Shared by every project on this device.
        Device,
        /// Inside one project's `salp/.local/` directory.
        Project,
    }
}

wire_enum! {
    /// Where an area's files live.
    #[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
    #[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
    #[serde(rename_all = "camelCase")]
    pub enum StorageBackend {
        /// A directory below the device data root or the project.
        Files,
        /// A browser IndexedDB database the IDE owns; the IDE sizes and clears it.
        BrowserDatabase,
    }
}

wire_enum! {
    /// Every place Salp keeps files for itself. [`StorageArea::info`] is the
    /// one registry of their locations: writers take their directory from it,
    /// and Settings › Storage lists every area from [`StorageArea::ALL`].
    #[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Hash)]
    #[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
    #[serde(rename_all = "camelCase")]
    pub enum StorageArea {
        /// Vanilla pack revisions, one partition each.
        Vanilla,
        /// Downloaded Bedrock Dedicated Server versions, one partition each.
        Bds,
        /// Script API declarations, one partition per Minecraft build plus `npm`.
        ScriptTypes,
        /// Extension modules, one partition per engine build.
        Extensions,
        /// Salp's data sources for building Salp itself, one partition per commit.
        DataSources,
        /// World preview snapshots.
        WorldPreview,
        /// Dedicated server instances and their runtime state.
        Servers,
        /// Desktop recent and favorite projects and unsaved-edit recovery.
        Ide,
        /// The desktop agent's home directory.
        Agent,
        /// Extensions installed in the IDE.
        InstalledExtensions,
        /// Live reload connections.
        LiveReload,
        /// Export history and per-computer settings.
        State,
        /// One project's rebuildable caches, one partition per area.
        ProjectCache,
        /// The TypeScript configs and types of one project's scripts, which
        /// other editors read.
        ProjectTypes,
        /// Files deleted in the IDE, kept for restore.
        ProjectTrash,
        /// Changes that are not in the project yet, one partition per draft.
        ProjectDrafts,
        /// Projects opened in the browser IDE and their folder permissions.
        ProjectLibrary,
        /// Pack icons shown in the IDE.
        PackIcons,
        /// Feature preview thumbnails.
        Thumbnails,
        /// The agent's conversations.
        AgentThreads,
        /// Images attached to agent threads.
        AgentImages,
        /// The agent's file changes, kept so they can be reviewed and undone.
        AgentJournal,
        /// Unsaved edits in the browser IDE.
        WorkspaceRecovery,
    }
}

/// Where and what one [`StorageArea`] is.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct StorageAreaInfo {
    /// Relative to the device data root ([`StorageScope::Device`]) or the
    /// project root ([`StorageScope::Project`]), with `/` separators. Browser
    /// databases name the IndexedDB database.
    pub path: &'static str,
    pub scope: StorageScope,
    pub backend: StorageBackend,
    pub label: &'static str,
    /// One directory per partition below `path`, each listed and removed alone.
    pub partitioned: bool,
    /// Salp downloads or rebuilds it on demand.
    pub rebuildable: bool,
    /// Settings may remove it. Data Salp needs to keep working is listed only.
    pub removable: bool,
}

impl StorageArea {
    /// Every area, in the order Settings lists them.
    pub const ALL: [Self; 23] = [
        Self::Vanilla,
        Self::Bds,
        Self::ScriptTypes,
        Self::Extensions,
        Self::DataSources,
        Self::WorldPreview,
        Self::PackIcons,
        Self::Thumbnails,
        Self::Servers,
        Self::Ide,
        Self::Agent,
        Self::InstalledExtensions,
        Self::LiveReload,
        Self::State,
        Self::ProjectLibrary,
        Self::AgentThreads,
        Self::AgentImages,
        Self::AgentJournal,
        Self::WorkspaceRecovery,
        Self::ProjectCache,
        Self::ProjectTypes,
        Self::ProjectTrash,
        Self::ProjectDrafts,
    ];

    /// The registry entry of this area. Every file and folder Salp names in
    /// an area is snake_case, like Minecraft's own.
    pub const fn info(self) -> StorageAreaInfo {
        use StorageBackend::{BrowserDatabase, Files};
        use StorageScope::{Device, Project};
        let (path, scope, backend, label, partitioned, rebuildable, removable) = match self {
            Self::Vanilla => (
                "cache/vanilla",
                Device,
                Files,
                "Vanilla packs",
                true,
                true,
                true,
            ),
            Self::Bds => (
                "cache/bds",
                Device,
                Files,
                "Dedicated servers",
                true,
                true,
                true,
            ),
            Self::ScriptTypes => (
                "cache/script_types",
                Device,
                Files,
                "Script API types",
                true,
                true,
                true,
            ),
            Self::Extensions => (
                "cache/extensions",
                Device,
                Files,
                "Compiled extensions",
                true,
                true,
                true,
            ),
            Self::DataSources => (
                "cache/data",
                Device,
                Files,
                "Data for building Salp",
                true,
                true,
                true,
            ),
            Self::WorldPreview => (
                "cache/world_preview",
                Device,
                Files,
                "World previews",
                false,
                true,
                true,
            ),
            Self::Servers => (
                "servers",
                Device,
                Files,
                "Server worlds and settings",
                false,
                false,
                false,
            ),
            Self::Ide => (
                "ide",
                Device,
                Files,
                "Recent projects and recovery",
                false,
                false,
                false,
            ),
            Self::Agent => ("agent", Device, Files, "Agent", false, false, false),
            Self::InstalledExtensions => (
                "extensions",
                Device,
                Files,
                "Installed extensions",
                false,
                false,
                false,
            ),
            Self::LiveReload => (
                "live_reload",
                Device,
                Files,
                "Live reload",
                false,
                false,
                false,
            ),
            Self::State => (
                "state",
                Device,
                Files,
                "Export history and computer settings",
                false,
                false,
                false,
            ),
            Self::ProjectCache => (
                "salp/.local/cache",
                Project,
                Files,
                "Project caches",
                true,
                true,
                true,
            ),
            Self::ProjectTypes => (
                "salp/.local/types",
                Project,
                Files,
                "Types for other editors",
                false,
                true,
                true,
            ),
            Self::ProjectTrash => (
                "salp/.local/trash",
                Project,
                Files,
                "Trash",
                false,
                false,
                true,
            ),
            Self::ProjectDrafts => (
                "salp/.local/drafts",
                Project,
                Files,
                "Drafts",
                true,
                false,
                true,
            ),
            Self::ProjectLibrary => (
                "salp_project_library",
                Device,
                BrowserDatabase,
                "Browser project library",
                false,
                false,
                false,
            ),
            Self::PackIcons => (
                "salp_pack_icons",
                Device,
                BrowserDatabase,
                "Pack icons",
                false,
                true,
                true,
            ),
            Self::Thumbnails => (
                "salp_thumbnails",
                Device,
                BrowserDatabase,
                "Preview thumbnails",
                false,
                true,
                true,
            ),
            Self::AgentThreads => (
                "salp_agent_threads",
                Device,
                BrowserDatabase,
                "Agent threads",
                false,
                false,
                false,
            ),
            Self::AgentImages => (
                "salp_agent_images",
                Device,
                BrowserDatabase,
                "Agent images",
                false,
                false,
                false,
            ),
            Self::AgentJournal => (
                "salp_agent_journal",
                Device,
                BrowserDatabase,
                "Agent change history",
                false,
                false,
                false,
            ),
            Self::WorkspaceRecovery => (
                "salp_workspace_recovery",
                Device,
                BrowserDatabase,
                "Browser unsaved edits",
                false,
                false,
                false,
            ),
        };
        StorageAreaInfo {
            path,
            scope,
            backend,
            label,
            partitioned,
            rebuildable,
            removable,
        }
    }

    /// [`StorageAreaInfo::path`].
    pub const fn path(self) -> &'static str {
        self.info().path
    }

    /// The area and partition (empty for a whole area) an entry id names.
    pub fn parse_entry_id(id: &str) -> Option<(Self, &str)> {
        let (path, name) = id.rsplit_once(':')?;
        let area = Self::ALL.into_iter().find(|area| area.path() == path)?;
        Some((area, name))
    }
}

impl StorageEntry {
    /// An empty entry for `partition` of `area` (empty for the whole area),
    /// with the area's registry facts. Its id is `<area path>:<partition>`.
    pub fn new(area: StorageArea, partition: &str, label: impl Into<String>) -> Self {
        let info = area.info();
        Self {
            id: format!("{}:{partition}", info.path),
            area,
            area_label: info.label.into(),
            scope: info.scope,
            backend: info.backend,
            label: label.into(),
            bytes: 0,
            files: None,
            edition: None,
            version: None,
            revision: None,
            rebuildable: info.rebuildable,
            removable: info.removable,
            in_use: false,
        }
    }
}

/// One removable group of files.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct StorageEntry {
    /// Opaque identity accepted by `storage.remove`.
    pub id: String,
    pub area: StorageArea,
    /// [`StorageAreaInfo::label`].
    pub area_label: String,
    pub scope: StorageScope,
    pub backend: StorageBackend,
    pub label: String,
    #[cfg_attr(feature = "typescript", ts(type = "number"))]
    pub bytes: u64,
    /// Files in the entry; absent where the host does not count them.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typescript", ts(optional, type = "number"))]
    pub files: Option<u64>,
    /// `stable` or `preview`, for entries tied to a Minecraft release.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typescript", ts(optional))]
    pub edition: Option<String>,
    /// Minecraft version, for entries tied to a release.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typescript", ts(optional))]
    pub version: Option<String>,
    /// Commit SHA for vanilla packs.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typescript", ts(optional))]
    pub revision: Option<String>,
    /// `true` for caches Salp rebuilds or downloads again on demand; `false`
    /// for files only the user can recreate, such as the project trash.
    pub rebuildable: bool,
    /// [`StorageAreaInfo::removable`].
    pub removable: bool,
    /// In use and not removable right now, e.g. a running server version.
    pub in_use: bool,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct StorageListRequest {
    /// Also list this project's `salp/.local/` entries.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typescript", ts(optional))]
    pub root_path: Option<String>,
    /// Only these areas; every area when absent. Measuring all of them walks
    /// server worlds and the agent's state, so pages that show one area ask
    /// for that area.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typescript", ts(optional))]
    pub areas: Option<Vec<StorageArea>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct StorageRemoveRequest {
    pub id: String,
    /// The project a project-scoped entry belongs to.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typescript", ts(optional))]
    pub root_path: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum StorageResponse {
    Entries { entries: Vec<StorageEntry> },
    Empty,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_registry_lists_every_area_once_in_snake_case_folders() {
        let mut seen = std::collections::HashSet::new();
        for area in StorageArea::ALL {
            // Exhaustive: a new area fails to compile until it is listed here.
            match area {
                StorageArea::Vanilla
                | StorageArea::Bds
                | StorageArea::ScriptTypes
                | StorageArea::Extensions
                | StorageArea::DataSources
                | StorageArea::WorldPreview
                | StorageArea::Servers
                | StorageArea::Ide
                | StorageArea::Agent
                | StorageArea::InstalledExtensions
                | StorageArea::LiveReload
                | StorageArea::State
                | StorageArea::ProjectCache
                | StorageArea::ProjectTypes
                | StorageArea::ProjectTrash
                | StorageArea::ProjectDrafts
                | StorageArea::ProjectLibrary
                | StorageArea::PackIcons
                | StorageArea::Thumbnails
                | StorageArea::AgentThreads
                | StorageArea::AgentImages
                | StorageArea::AgentJournal
                | StorageArea::WorkspaceRecovery => {}
            }
            assert!(seen.insert(area), "{area:?} is listed twice");
            let info = area.info();
            // Folders, files and browser databases alike.
            for segment in info.path.split('/') {
                let name = segment.strip_prefix('.').unwrap_or(segment);
                assert!(
                    !name.is_empty()
                        && name
                            .bytes()
                            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == b'_'),
                    "{area:?} name `{}` is not snake_case",
                    info.path
                );
            }
            if info.backend == StorageBackend::Files {
                assert_eq!(
                    info.path.starts_with("salp/.local/"),
                    info.scope == StorageScope::Project,
                    "{area:?}"
                );
            }
        }
        assert_eq!(seen.len(), 23);
        let paths: std::collections::HashSet<_> =
            StorageArea::ALL.iter().map(|area| area.path()).collect();
        assert_eq!(
            paths.len(),
            StorageArea::ALL.len(),
            "paths name one area each"
        );
    }

    #[test]
    fn entry_ids_round_trip() {
        let entry = StorageEntry::new(StorageArea::ScriptTypes, "stable_1.21.90", "Stable");
        assert_eq!(entry.id, "cache/script_types:stable_1.21.90");
        assert_eq!(
            StorageArea::parse_entry_id(&entry.id),
            Some((StorageArea::ScriptTypes, "stable_1.21.90"))
        );
        assert_eq!(
            StorageArea::parse_entry_id("salp/.local/trash:"),
            Some((StorageArea::ProjectTrash, ""))
        );
        assert_eq!(StorageArea::parse_entry_id("cache/other:x"), None);
    }
}
