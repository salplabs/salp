//! Build pipeline SPI shared by `salp_project` (engine) and `salp_std` (impl).
//!
//! [`PluginRegistry`] maps typed loader/transformer/encoder IDs to trait
//! objects and wraps every call with cancellation and profiling. Keeps
//! oxc/script dependencies out of the engine crate while letting
//! `salp_std` implement loaders without depending on `salp_project`.

mod content;
mod encode;
mod error;
mod finalize;
mod loaders;
mod merge;
mod plugins;
mod registry;
mod spi;
mod stringify;
mod transforms;
pub use transforms::{extend, import, omit, BuiltinTransform, TransformError};

pub use content::{resolve_relative, AppliedTransformer, ContentKind, ModuleContent, OpenJson};
pub use encode::{encode_content, encode_content_shared, encode_with_strings};
pub use error::PipelineError;
pub use finalize::{FileGlobs, FinalizeCx, FinalizePack, FinalizedFile, Finalizer, PackReader};
mod lang_text;
pub use lang_text::LangText;
pub use loaders::{
    add_option_transformers, json_output_path, load_json, load_json_text, load_lang,
    load_lang_shared, option_transformers, BuiltinLoadError,
};
pub use merge::{deep_merge, deep_merge_into, ArrayMerge, MergeOptions};
pub use plugins::{
    discover_build_extensions, resolve_plugin_path, DiscoveredExtension, PluginError,
};
pub use registry::{
    unknown_transformer, PluginRegistry, RegistrationKind, SchemaCheck, TransformerBinding,
    TransformerChecks, TransformerReads, TransformerSource,
};
pub use spi::{
    BuildPipeline, EncodeCx, Encoder, FingerprintLookup, GeneratorProfile, LoadCx, LoadOutput,
    Loader, LoaderId, PluginHookProfile, PrepareContext, PreparedLoad, Source, SourceLookup,
    TransformCx, TransformSession, Transformer, TransformerId, VirtualFileInput,
};
pub use stringify::{stringify_json, stringify_json_raw, stringify_json_text_raw};
