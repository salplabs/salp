//! Public result and option types for the build engine.
//!
//! Pipeline SPI types live in [`salp_pipeline`] and are re-exported through
//! [`crate::pipeline`]. Orchestration stays in session/load/transform/encode.

use std::collections::{BTreeMap, BTreeSet};
use std::sync::{Arc, Mutex};

use crate::cache::CachedOutput;
use camino::{Utf8Path, Utf8PathBuf};
use miette::Diagnostic;
use salp_fs::{FsError, PathKey, PathMapExt};
use salp_pipeline::PipelineError;
use thiserror::Error;

use crate::graph::CycleError;
use salp_project_config::{BuildMode, OverwriteRule, ProjectConfigError, TargetPlan};
use salp_workspace::DiscoverError;

#[derive(Debug, Error, Diagnostic)]
pub enum BuildError {
    #[error("Salp build cancelled")]
    Cancelled,
    #[error("stale commit permit for session `{session}` revision {revision}")]
    StaleRevision { session: String, revision: u64 },
    #[error("commit permit for session `{session}` revision {revision} was already consumed")]
    PermitConsumed { session: String, revision: u64 },
    #[error(transparent)]
    #[diagnostic(transparent)]
    Config(#[from] ProjectConfigError),
    #[error(transparent)]
    Discover(#[from] DiscoverError),
    #[error(transparent)]
    Fs(#[from] FsError),
    /// Output publication context stays separate from the backend's failure path.
    #[error("output {operation} failed for {path}: {source}")]
    OutputMutation {
        path: Utf8PathBuf,
        operation: &'static str,
        #[source]
        source: FsError,
    },
    #[error(transparent)]
    Cycle(#[from] CycleError),
    /// Pretty diagnostic (including script errors with source spans).
    #[error(transparent)]
    #[diagnostic(transparent)]
    Diagnostic(#[diagnostic(transparent)] Box<dyn Diagnostic + Send + Sync>),
    #[error(transparent)]
    #[diagnostic(transparent)]
    Query(#[from] crate::queries::BuildQueryError),
    #[error("{0}")]
    Other(String),
    #[error("{cause}; output rollback failed: {}", failures.iter().map(|(path, error)| format!("{path}: {error}")).collect::<Vec<_>>().join("; "))]
    OutputRollback {
        #[source]
        cause: Box<BuildError>,
        failures: Vec<(Utf8PathBuf, FsError)>,
    },
    #[error("build failed in strict mode with {} warning(s)", warnings.len())]
    #[diagnostic(help("fix the warnings below, or drop `--strict` or the profile's `strict`"))]
    Strict { warnings: Vec<String> },
    #[error("multiple source files resolve to output `{output}`: {}", sources.iter().map(ToString::to_string).collect::<Vec<_>>().join(", "))]
    OutputCollision {
        output: Utf8PathBuf,
        sources: Vec<Utf8PathBuf>,
    },
    #[error(
        "refusing to publish into `{manifest}`. {}",
        unmanaged_pack_help(.pack, .destination)
    )]
    UnmanagedOutputPack {
        manifest: Utf8PathBuf,
        /// Pack id from `packs`.
        pack: String,
        /// Destination id (`project`, `minecraft`, …).
        destination: String,
    },
}

impl BuildError {
    pub(crate) fn overwrite_selector(pack: &str, destination: &str) -> Option<String> {
        let selector = format!("{pack}@{destination}");
        let rule = OverwriteRule::parse(&selector);
        // A retry must identify only this pack at this destination.
        (rule.pack.as_deref() == Some(pack)
            && rule.destination.as_deref() == Some(destination)
            && rule.allows(pack, destination))
        .then_some(selector)
    }
}

fn unmanaged_pack_help(pack: &str, destination: &str) -> String {
    match BuildError::overwrite_selector(pack, destination) {
        Some(selector) => {
            // A folder may contain spaces, quotes or shell metacharacters.
            let plain = |c: u8| {
                c.is_ascii_alphanumeric()
                    || b"-_.@:/".contains(&c)
                    || cfg!(windows) && c == b'\\'
            };
            let argument = if selector.bytes().all(plain) {
                selector
            } else if cfg!(windows) {
                // Both cmd and PowerShell read these, and no path contains one.
                format!("\"{selector}\"")
            } else {
                format!("'{}'", selector.replace('\'', "'\\''"))
            };
            format!(
                "Salp didn't write the `{pack}` pack there. Choose another target, or replace it with --overwrite {argument}"
            )
        }
        None => "Salp didn't write the pack there. Choose another target or set a nonempty pack ID without `*` or `@`.".into(),
    }
}

impl From<PipelineError> for BuildError {
    fn from(error: PipelineError) -> Self {
        match error {
            PipelineError::Cancelled => Self::Cancelled,
            PipelineError::Fs(error) => Self::Fs(error),
            PipelineError::Diagnostic(diagnostic) => Self::Diagnostic(diagnostic),
            PipelineError::Other(message) => Self::Other(message),
        }
    }
}

#[derive(Debug, Clone)]
pub struct BuildOptions {
    pub mode: BuildMode,
    /// Destinations, usually a profile's targets with this machine's resolver.
    pub targets: TargetPlan,
    /// Fail the build when recoverable warnings were collected.
    pub strict: bool,
    /// Ephemeral emitted-output state used by a long-running development session.
    /// It is intentionally never serialized to the project filesystem.
    pub memory_outputs: Option<Arc<MemoryOutputState>>,
    /// Collect per-phase timings for the caller to display.
    pub profile: bool,
    /// Trust matching output-cache records without re-reading target files.
    pub trust_output: bool,
    /// Ignore all persisted cache entries for this build.
    pub no_cache: bool,
    /// Only what the build makes of the sources matters: it is prepared for
    /// [`crate::ProjectBuildHost::effective_outputs`] and never committed.
    /// Files that are only copied are neither read nor encoded.
    pub evaluate_only: bool,
    /// Packs that may replace existing destination packs Salp didn't write.
    /// Cleared once a build publishes.
    pub overwrite: Vec<OverwriteRule>,
}

impl Default for BuildOptions {
    fn default() -> Self {
        Self {
            mode: BuildMode::Production,
            targets: TargetPlan::default(),
            strict: false,
            memory_outputs: None,
            profile: false,
            trust_output: false,
            no_cache: false,
            evaluate_only: false,
            overwrite: Vec::new(),
        }
    }
}

/// Output bytes retained only for the lifetime of a dev process.
#[derive(Debug, Default)]
pub struct MemoryOutputState {
    outputs: Mutex<BTreeMap<PathKey, CachedOutput>>,
}

impl MemoryOutputState {
    /// Whether this process has successfully emitted different bytes for an output.
    #[cfg(test)]
    pub(super) fn needs_write(&self, path: &Utf8Path, bytes: &[u8]) -> bool {
        self.needs_write_encoded(path, &CachedOutput::from_bytes(bytes))
    }

    pub(crate) fn needs_write_encoded(&self, path: &Utf8Path, record: &CachedOutput) -> bool {
        self.outputs
            .lock()
            .expect("memory output lock poisoned")
            .get_path(path)
            != Some(record)
    }

    /// Record bytes only after they have been written or verified on disk.
    #[cfg(test)]
    pub(super) fn record(&self, path: &Utf8Path, bytes: &[u8]) {
        self.record_encoded(path, CachedOutput::from_bytes(bytes));
    }

    pub(crate) fn record_encoded(&self, path: &Utf8Path, record: CachedOutput) {
        self.outputs
            .lock()
            .expect("memory output lock poisoned")
            .insert(PathKey::from(path.to_owned()), record);
    }

    pub(super) fn remove(&self, path: &Utf8Path) {
        self.outputs
            .lock()
            .expect("memory output lock poisoned")
            .remove_path(path);
    }
}

#[derive(Debug, Default, Clone)]
pub struct BuildStats {
    pub files_written: usize,
    /// Outputs already present with exactly the requested bytes.
    pub files_cached: usize,
    /// Modules processed for this build (currently all discovered graph nodes).
    pub files_rebuilt: usize,
    pub files_discovered: usize,
    pub files_omitted: usize,
    pub files_pruned: usize,
    pub warnings: Vec<String>,
    pub artifact_hits: usize,
    pub artifact_misses: usize,
    pub profile: Option<BuildProfile>,
    /// Source store revision captured at build entry. Stale workers must not
    /// publish results against a newer one.
    pub input_revision: u64,
    /// What a committed build changed in each destination, in destination order.
    pub published: Vec<PublishedDestination>,
}

/// Files one commit wrote to and removed from one destination.
#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct PublishedDestination {
    pub id: String,
    /// The folder packs went to.
    pub root: Utf8PathBuf,
    /// A named target that isn't available here went to the fallback folder.
    pub fallback: bool,
    pub written: Vec<Utf8PathBuf>,
    pub removed: Vec<Utf8PathBuf>,
    /// What a game running from this destination needs to pick up the changes.
    pub reload: Option<salp_project_config::reload::PackReload>,
}

impl PublishedDestination {
    /// Group a commit's writes and removals by the destination they landed in.
    pub(crate) fn report<'a>(
        targets: &salp_project_config::OutputTargets,
        written: impl IntoIterator<Item = &'a Utf8Path>,
        removed: impl IntoIterator<Item = &'a Utf8Path>,
    ) -> Vec<Self> {
        let mut report = targets
            .destinations()
            .iter()
            .map(|destination| Self {
                id: destination.id.clone(),
                root: destination.root().to_owned(),
                fallback: destination.fallback_for.is_some(),
                ..Self::default()
            })
            .collect::<Vec<_>>();
        for path in written {
            if let Some(index) = targets.destination_of(path) {
                report[index].written.push(path.to_owned());
            }
        }
        for path in removed {
            if let Some(index) = targets.destination_of(path) {
                report[index].removed.push(path.to_owned());
            }
        }
        // Games load packs from development layouts; project folders reload nothing.
        for (published, destination) in report.iter_mut().zip(targets.destinations()) {
            let salp_project_config::target::Layout::DevelopmentPacks { root } =
                &destination.layout
            else {
                continue;
            };
            let mut need = salp_project_config::reload::ReloadNeed::default();
            for path in published.written.iter().chain(&published.removed) {
                if let Ok(relative) = path.strip_prefix(root) {
                    need.change(salp_project_config::reload::inside_development_pack(
                        relative.as_str(),
                    ));
                }
            }
            published.reload = need.get();
        }
        report
    }
}

impl From<&BuildStats> for salp_protocol::BuildStats {
    fn from(stats: &BuildStats) -> Self {
        Self {
            files_written: stats.files_written,
            files_cached: stats.files_cached,
            files_rebuilt: stats.files_rebuilt,
            files_discovered: stats.files_discovered,
            files_omitted: stats.files_omitted,
            files_pruned: stats.files_pruned,
            artifact_hits: stats.artifact_hits,
            artifact_misses: stats.artifact_misses,
            input_revision: stats.input_revision,
            warnings: stats.warnings.clone(),
            profile: stats
                .profile
                .as_ref()
                .and_then(|profile| serde_json::to_value(profile).ok()),
            published: stats
                .published
                .iter()
                .map(|destination| salp_protocol::PublishedDestination {
                    id: destination.id.clone(),
                    root: destination.root.to_string(),
                    fallback: destination.fallback,
                    files_written: destination.written.len(),
                    files_removed: destination.removed.len(),
                    written: relative_paths(&destination.root, &destination.written),
                    removed: relative_paths(&destination.root, &destination.removed),
                    reload: destination.reload,
                })
                .collect(),
        }
    }
}

impl From<BuildStats> for salp_protocol::BuildStats {
    fn from(stats: BuildStats) -> Self {
        (&stats).into()
    }
}

impl From<salp_protocol::BuildStats> for BuildStats {
    fn from(stats: salp_protocol::BuildStats) -> Self {
        Self {
            files_written: stats.files_written,
            files_cached: stats.files_cached,
            files_rebuilt: stats.files_rebuilt,
            files_discovered: stats.files_discovered,
            files_omitted: stats.files_omitted,
            files_pruned: stats.files_pruned,
            artifact_hits: stats.artifact_hits,
            artifact_misses: stats.artifact_misses,
            input_revision: stats.input_revision,
            warnings: stats.warnings,
            // Wire profile is opaque JSON; engine pretty-printing uses typed profiles.
            profile: stats
                .profile
                .and_then(|value| serde_json::from_value(value).ok()),
            // Paths stay in process; the wire carries counts.
            published: Vec::new(),
        }
    }
}

/// Explicit graph membership changes produced by an incremental rebuild.
#[derive(Debug, Default, Clone)]
pub struct RebuildGraphDelta {
    pub added: BTreeSet<PathKey>,
    pub removed: BTreeSet<PathKey>,
    /// Paths from the rebuild input (and dirty set) that remain in the graph.
    pub changed: BTreeSet<PathKey>,
    /// When false, the rebuild took the full-rebuild path and callers must
    /// refresh graph-derived dependency/output metadata for the whole graph.
    pub incremental: bool,
}

/// Result of [`crate::BuildHost::rebuild`] / [`crate::ProjectBuildHost::rebuild`].
#[derive(Debug, Default)]
pub struct RebuildResult {
    pub stats: BuildStats,
    pub delta: RebuildGraphDelta,
}

impl std::ops::Deref for RebuildResult {
    type Target = BuildStats;

    fn deref(&self) -> &Self::Target {
        &self.stats
    }
}

impl From<RebuildResult> for BuildStats {
    fn from(value: RebuildResult) -> Self {
        value.stats
    }
}

/// Opt-in wall-clock timings for a build. Values are milliseconds to keep this
/// portable across the native CLI and the WASM API.
#[derive(Debug, Default, Clone, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BuildProfile {
    pub discovery_ms: u128,
    pub read_ms: u128,
    pub load_ms: u128,
    pub transform_ms: u128,
    pub encode_ms: u128,
    pub output_validation_ms: u128,
    pub write_ms: u128,
    pub prune_ms: u128,
    pub cache_save_ms: u128,
    pub script_prepare_ms: u128,
    pub peak_parallelism: usize,
    pub script_cache_hits: usize,
    pub script_cache_misses: usize,
    pub load_calls: usize,
    pub transform_calls: usize,
    pub encode_calls: usize,
    pub plugin_hooks: Vec<PluginHookProfile>,
    pub generators: Vec<GeneratorProfile>,
    /// Incremental rebuild: modules in the dirty set.
    pub dirty_count: usize,
    /// Incremental rebuild: modules whose import edges were refreshed.
    pub refresh_count: usize,
    /// Pack-level finalizers that ran.
    pub finalize_count: usize,
    /// Incremental: expand dirty set, clear edges, reload sources.
    pub schedule_ms: u128,
    /// Time spent evaluating pack finalizers.
    pub finalize_ms: u128,
    /// Incremental: collision checks and encode/cache-hit decisions.
    pub emit_validate_ms: u128,
    /// Incremental: output filesystem mutations.
    pub emit_write_ms: u128,
    /// Incremental: in-memory cache record updates (not disk flush).
    pub cache_ms: u128,
}

pub use salp_pipeline::{
    BuildPipeline, FingerprintLookup, GeneratorProfile, LoadOutput, PluginHookProfile,
    PrepareContext,
};

/// The first paths of `paths`, relative to `root`, for a publish report.
fn relative_paths(root: &Utf8Path, paths: &[Utf8PathBuf]) -> Vec<String> {
    paths
        .iter()
        .take(salp_protocol::PUBLISHED_PATHS)
        .map(|path| path.strip_prefix(root).unwrap_or(path).to_string())
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn memory_output_state_short_circuits_on_length_mismatch() {
        let state = MemoryOutputState::default();
        state.record(Utf8Path::new("out/a.json"), b"1234");
        assert!(state.needs_write(Utf8Path::new("out/a.json"), b"12345"));
    }
}
