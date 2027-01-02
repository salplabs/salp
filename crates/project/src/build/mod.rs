//! Full build orchestration with module graph and std loaders/transformers.
//!
//! Pure load/transform/encode stages live in [`crate::queries`]; the host
//! schedules their dependency graph and performs effects.
//! [`BuildHost`] retains discovery, loader prep, permits, and commit glue.

mod encode;
pub(crate) mod fingerprint;
#[cfg(not(target_arch = "wasm32"))]
mod identity;
mod load;
#[cfg(not(target_arch = "wasm32"))]
mod output_guard;
#[cfg(not(target_arch = "wasm32"))]
pub(crate) mod outside;
pub(crate) mod partial;
mod session;
pub(crate) mod stamp;
mod transaction;
mod transform;
mod types;

/// Modules from which a stage without effects runs on all cores.
pub(crate) const PARALLEL_MODULES: usize = 32;

pub(crate) use encode::CloneSource;
pub use encode::OutputCommitPermit;
pub use load::{build_project, build_with_config};
pub(crate) use session::{BuildHost, Publication};
pub use types::{
    BuildError, BuildOptions, BuildStats, MemoryOutputState, PublishedDestination,
    RebuildGraphDelta, RebuildResult,
};
