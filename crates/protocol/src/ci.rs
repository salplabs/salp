//! The report of a CI run, which `salp ci` writes as `salp-ci.json`.

use super::*;

/// Runs what `salp ci` does without options: check the saved files, make the
/// profile's exports in `target/ci/` and report both there.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct CiRequest {
    pub root_path: String,
    /// Build profile whose exports to make; `ci` when unset.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typescript", ts(optional))]
    pub profile: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct CiReport {
    pub version: u8,
    pub project: String,
    pub profile: String,
    pub event: CiEvent,
    pub channel: Option<String>,
    /// `null` when checks are off.
    pub check: Option<CiCheck>,
    pub exports: Vec<CiExport>,
    /// Compared with the base commit; `null` without one.
    pub changes: Option<CiChanges>,
    /// Why making the exports failed.
    pub error: Option<String>,
}

/// What started a run.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase", tag = "kind")]
pub enum CiEvent {
    PullRequest {
        #[cfg_attr(feature = "typescript", ts(type = "number"))]
        number: u64,
    },
    Branch {
        name: String,
    },
    Tag {
        name: String,
    },
    /// Another CI service, described with `--channel` and the build flags.
    Custom,
    Local,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct CiCheck {
    pub passed: bool,
    pub deny_warnings: bool,
    pub errors: usize,
    pub warnings: usize,
    pub files_checked: usize,
    /// Most severe first.
    pub diagnostics: Vec<LintDiagnostic>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct CiExport {
    pub format: ExportFormat,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typescript", ts(optional))]
    pub world: Option<String>,
    /// Relative to the report's folder.
    pub file: String,
    pub version: Option<String>,
    #[cfg_attr(feature = "typescript", ts(type = "number"))]
    pub bytes: u64,
    /// The size of the same export of the base commit, if that one builds.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typescript", ts(optional, type = "number"))]
    pub base_bytes: Option<u64>,
    pub sha256: String,
}

/// The project's files that differ from the base commit, by what they are.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct CiChanges {
    /// The commit compared with.
    pub base: String,
    /// Those with most changes first.
    pub kinds: Vec<CiChange>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct CiChange {
    /// Such as `Entities` or `Textures`.
    pub kind: String,
    pub added: usize,
    pub modified: usize,
    pub removed: usize,
}

/// What changed files look and sound like before and after, which `salp ci`
/// writes as `salp-visuals.json`. A page draws it; nothing here is drawn yet.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct CiVisuals {
    pub version: u8,
    pub items: Vec<CiVisual>,
    /// Every file that `items` name by index. Both sides share unchanged ones.
    pub files: Vec<CiVisualFile>,
    /// Items left out because there were too many or they were too large.
    pub omitted: usize,
}

/// One file as it is on one side or on both.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct CiVisualFile {
    pub path: String,
    /// A JSON file, without its comments.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typescript", ts(optional, type = "unknown"))]
    pub json: Option<serde_json::Value>,
    /// Any other file, as Base64.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typescript", ts(optional))]
    pub data: Option<String>,
}

/// Something people see or hear in the game. Added ones have no `before`,
/// removed ones no `after`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase", tag = "kind")]
pub enum CiVisual {
    /// A client entity, attachable or block, or a geometry that none uses.
    Model {
        name: String,
        before: Option<Box<CiModelLook>>,
        after: Option<Box<CiModelLook>>,
    },
    Particle {
        name: String,
        before: Option<CiParticleLook>,
        after: Option<CiParticleLook>,
    },
    Texture {
        name: String,
        before: Option<usize>,
        after: Option<usize>,
    },
    Sound {
        name: String,
        before: Option<usize>,
        after: Option<usize>,
    },
}

/// The files that draw a model, as indexes into [`CiVisuals::files`].
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct CiModelLook {
    /// The definition that binds the others; none for a geometry on its own.
    pub owner: Option<usize>,
    /// The identifier in the file `geometry`.
    pub identifier: String,
    pub geometry: usize,
    /// The default texture first.
    pub textures: Vec<usize>,
    pub animations: Vec<usize>,
    pub animation_controllers: Vec<usize>,
    pub render_controllers: Vec<usize>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct CiParticleLook {
    pub definition: usize,
    pub texture: Option<usize>,
}
