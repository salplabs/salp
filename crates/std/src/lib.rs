//! Built-in loaders and transformers (port of `@salp/std`).

mod builtins;
mod debug;
mod embedded;
#[cfg(any(feature = "native-quickjs", feature = "wasm"))]
mod javascript_runtime;
mod language_loader;
#[cfg(any(feature = "native-quickjs", feature = "wasm"))]
pub use javascript_runtime::reset_script_hosts;

/// Without a script runtime there is no module state to reset.
#[cfg(not(any(feature = "native-quickjs", feature = "wasm")))]
pub fn reset_script_hosts() {}
mod loaders;
mod pack_contents;
mod pipeline;
mod plugins;
mod script_bundle;
mod transformers;
mod wasm_hooks;

pub use loaders::LoaderError;
pub use pack_contents::pack_contents;
pub use pipeline::BuiltinPipeline;
pub use plugins::PluginRegistry;
pub use salp_pipeline::LoadOutput;
pub use salp_pipeline::{encode_content, stringify_json, stringify_json_raw};
pub use salp_pipeline::{BuildPipeline, TransformCx, TransformSession};
pub use transformers::{transformer_catalog, TransformError, TransformerCatalogEntry};
