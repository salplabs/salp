//! Retained pure loading, transformation, script and encoding queries.
//!
//! The project host owns scheduling, filesystem effects and output publication.
//! This database cannot link language/index engines through feature unification.

mod capture;
mod database;
mod error;
mod inventory;
mod modules;
mod script;

pub use capture::{SourceCapture, SourcesCheckpoint};
pub use database::{Db, SalpDatabase};
pub use error::BuildQueryError;
pub use inventory::SourceInventory;
pub(crate) use modules::load_text;
pub use modules::{
    loaded_module, module_content_to_pipeline, LoadedModuleView, LoaderOptions, ModuleContentKind,
    ModuleContentView,
};
pub use salp_source::SourceFile;
pub use script::{
    script_bundle, script_module, BundleValue, GraphValue, ModuleValue, ScriptCheckpoint,
    ScriptEntry, ScriptModule, ScriptSession,
};
