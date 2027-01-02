//! Project utilities and the optional `build` execution engine.

pub mod archive;
#[cfg(feature = "build")]
mod build;
#[cfg(all(feature = "build", not(target_arch = "wasm32")))]
pub use build::{
    outside::OutsideInput,
    stamp::{inputs_unchanged, now_ns, trusted_version, Renewals, TrustedInput, TrustedSources},
};
#[cfg(feature = "build")]
mod cache;
mod ci_workflows;
#[cfg(test)]
mod export_allocation_integration;
#[cfg(feature = "build")]
pub mod graph;
mod host_error;
pub mod mctemplate;
#[cfg(feature = "build")]
pub mod output;
#[cfg(feature = "build")]
mod output_registry;
#[cfg(feature = "build")]
pub mod queries;
pub mod scaffold;
#[cfg(feature = "build")]
mod session;

#[cfg(feature = "build")]
pub use crate::queries::SourceCapture;
pub use archive::{adopt_packs, create_mcaddon, find_packs, import_mcaddon, mcaddon_files};
#[cfg(feature = "build")]
pub use build::{
    build_project, build_with_config, BuildError, BuildOptions, BuildStats, MemoryOutputState,
    OutputCommitPermit, PublishedDestination, RebuildGraphDelta, RebuildResult,
};
#[cfg(feature = "build")]
pub use cache::BuildCache;
pub use ci_workflows::{install_ci_workflows, CiWorkflowFile, CiWorkflowOptions, CiWorkflowState};
#[cfg(feature = "build")]
pub use graph::{
    resolve_relative, AppliedTransformer, ContentKind, CycleError, ModuleContent, ModuleGraph,
    ModuleNode,
};
pub use host_error::host_error_from_config;
#[cfg(feature = "build")]
pub use host_error::{build_stats_wire, host_error_from_build, host_error_from_fs};
#[cfg(not(target_arch = "wasm32"))]
pub use mctemplate::read_native_tree;
pub use mctemplate::{
    mctemplate_files, mcworld_files, read_project_tree, world_zip_options, MctemplateMetadata,
    WorldArchiveError, WorldArchiveFiles,
};
#[cfg(feature = "build")]
pub use output_registry::{OutputMapping, OutputRegistry};
pub(crate) use scaffold::sanitize_namespace;
pub use scaffold::{
    scaffold_catalog, scaffold_project, validate_project_name, validate_scaffold_options,
    ScaffoldCatalog, ScaffoldError, ScaffoldExperimentalInfo, ScaffoldFileSelection,
    ScaffoldOptions, ScaffoldPackInfo, ScaffoldPackLayout, ScaffoldPackType, ScaffoldPresetInfo,
};
#[cfg(feature = "build")]
pub use session::{
    BuildChange, BuildDelta, BuildRun, CommittedBuild, DiskChange, FileChange, PlannedChanges,
    PreparedBuild, ProjectBuildHost,
};
