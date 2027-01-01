//! Project lint requests and reports.
//!
//! One lint engine serves `salp check`, the desktop IDE and the browser IDE.
//! Diagnostics carry hierarchical rule ids (`std/schema/deprecated`,
//! `std/doctor/gitignore`, `<plugin>/<rule>`) that `salp.check.rules` configures.

use super::*;

/// Which family of rules produced a diagnostic.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, PartialOrd, Ord, Hash)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub enum LintCategory {
    /// Project setup checks (`std/doctor/*`).
    Project,
    /// Language-server findings for JSON, Molang, mcfunction and `.lang`.
    Language,
    /// JavaScript plugin rules.
    Plugin,
}

impl LintCategory {
    pub const ALL: [Self; 3] = [Self::Project, Self::Language, Self::Plugin];
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, PartialOrd, Ord, Hash)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub enum LintSeverity {
    Error,
    Warning,
    Info,
    Hint,
}

/// Which fixes a lint run writes back to the project.
#[derive(Debug, Clone, Copy, Default, Serialize, Deserialize, PartialEq, Eq)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub enum LintFixMode {
    /// Report fixes without applying them.
    #[default]
    None,
    /// Apply fixes marked safe (plugin replacements, setup fixes).
    Safe,
    /// Also apply suggested fixes, such as editor quick fixes.
    All,
}

/// Unsaved editor text linted instead of the file on disk.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct LintOverlay {
    pub path: String,
    pub text: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct LintRunRequest {
    pub root_path: String,
    /// Project-relative files or directories to check. Empty checks the whole
    /// project; project setup rules run either way.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    #[cfg_attr(feature = "typescript", ts(as = "Option<Vec<String>>", optional))]
    pub paths: Vec<String>,
    /// Rule families to run. Empty runs all of them.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    #[cfg_attr(feature = "typescript", ts(as = "Option<Vec<LintCategory>>", optional))]
    pub categories: Vec<LintCategory>,
    #[serde(default)]
    #[cfg_attr(feature = "typescript", ts(as = "Option<LintFixMode>", optional))]
    pub fix: LintFixMode,
    /// Overlays are linted but never written; fixes for them are reported only.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    #[cfg_attr(feature = "typescript", ts(as = "Option<Vec<LintOverlay>>", optional))]
    pub overlays: Vec<LintOverlay>,
    /// Ignore and do not update `salp/.local/cache/db/lint.json`.
    #[serde(default)]
    #[cfg_attr(feature = "typescript", ts(as = "Option<bool>", optional))]
    pub no_cache: bool,
}

impl LintRunRequest {
    pub fn new(root_path: impl Into<String>) -> Self {
        Self {
            root_path: root_path.into(),
            paths: Vec::new(),
            categories: Vec::new(),
            fix: LintFixMode::None,
            overlays: Vec::new(),
            no_cache: false,
        }
    }

    pub fn runs(&self, category: LintCategory) -> bool {
        self.categories.is_empty() || self.categories.contains(&category)
    }
}

/// A zero-based position. `character` counts UTF-16 code units like LSP;
/// `offset` is the UTF-8 byte offset into the file.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, PartialOrd, Ord)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct LintPosition {
    pub line: u32,
    pub character: u32,
    pub offset: u32,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct LintRange {
    pub start: LintPosition,
    pub end: LintPosition,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct LintTextEdit {
    /// Project-relative file the edit applies to. A missing file is created.
    pub path: String,
    pub range: LintRange,
    pub new_text: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct LintFix {
    pub title: String,
    /// Safe fixes keep the meaning of the content and are applied by
    /// `salp check --fix`; others need `--unsafe-fixes` or a review in the IDE.
    pub safe: bool,
    pub edits: Vec<LintTextEdit>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct LintDiagnostic {
    pub rule: String,
    pub category: LintCategory,
    pub severity: LintSeverity,
    /// Project-relative file; `None` for project-wide findings.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typescript", ts(optional))]
    pub path: Option<String>,
    pub message: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typescript", ts(optional))]
    pub help: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typescript", ts(optional))]
    pub range: Option<LintRange>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    #[cfg_attr(feature = "typescript", ts(as = "Option<Vec<LintFix>>", optional))]
    pub fixes: Vec<LintFix>,
}

/// Phase timings in milliseconds and cache counters.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct LintProfile {
    #[cfg_attr(feature = "typescript", ts(type = "number"))]
    pub setup_ms: u64,
    #[cfg_attr(feature = "typescript", ts(type = "number"))]
    pub project_ms: u64,
    #[cfg_attr(feature = "typescript", ts(type = "number"))]
    pub load_ms: u64,
    #[cfg_attr(feature = "typescript", ts(type = "number"))]
    pub language_ms: u64,
    #[cfg_attr(feature = "typescript", ts(type = "number"))]
    pub plugin_ms: u64,
    #[cfg_attr(feature = "typescript", ts(type = "number"))]
    pub fix_ms: u64,
    pub cache_hits: usize,
    pub cache_misses: usize,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct LintReport {
    /// Remaining findings, ordered by path, position and rule. Findings
    /// resolved by applied fixes are left out.
    pub diagnostics: Vec<LintDiagnostic>,
    pub files_checked: usize,
    pub errors: usize,
    pub warnings: usize,
    pub fixes_applied: usize,
    /// Project-relative files written by applied fixes.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    #[cfg_attr(feature = "typescript", ts(as = "Option<Vec<String>>", optional))]
    pub fixed_files: Vec<String>,
    pub profile: LintProfile,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum LintResponse {
    Report(LintReport),
    Ci(CiReport),
}
