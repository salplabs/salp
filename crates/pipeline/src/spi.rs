//! Typed pipeline SPI: loaders, transformers, encoders, and host-facing [`BuildPipeline`].

use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::future::Future;
use std::pin::Pin;
use std::sync::atomic::AtomicBool;
use std::sync::Arc;

use camino::{Utf8Path, Utf8PathBuf};
use salp_fs::ProjectFs;
use salp_project_config::BuildMode;

use crate::content::AppliedTransformer;
use crate::content::ModuleContent;
use crate::error::PipelineError;
use crate::registry::PluginRegistry;

/// On-demand fingerprint lookup for script prepare cache validation.
pub trait FingerprintLookup: Send + Sync {
    fn fingerprint(&self, path: &Utf8Path) -> Option<&str>;
}

impl FingerprintLookup for BTreeMap<Utf8PathBuf, String> {
    fn fingerprint(&self, path: &Utf8Path) -> Option<&str> {
        self.get(path).map(String::as_str)
    }
}

impl FingerprintLookup for salp_cache::ProjectInventory {
    fn fingerprint(&self, path: &Utf8Path) -> Option<&str> {
        self.get(path).map(|state| state.fingerprint.as_str())
    }
}

/// Stable loader name used for config matching and registry dispatch.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct LoaderId(pub String);

impl LoaderId {
    pub fn new(name: impl Into<String>) -> Self {
        Self(name.into())
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }
}

/// Stable transformer name (without `@` prefix).
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct TransformerId(pub String);

impl TransformerId {
    pub fn new(name: impl Into<String>) -> Self {
        Self(name.into())
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }
}

/// Source bytes presented to a loader.
#[derive(Debug, Clone)]
pub struct Source {
    pub path: Utf8PathBuf,
    pub bytes: Vec<u8>,
}

impl Source {
    pub fn new(path: impl Into<Utf8PathBuf>, bytes: Vec<u8>) -> Self {
        Self {
            path: path.into(),
            bytes,
        }
    }
}

/// Per-load context (mode, options, cancellation).
pub struct LoadCx {
    pub mode: BuildMode,
    pub options: BTreeMap<String, serde_json::Value>,
    pub(crate) cancellation: Arc<AtomicBool>,
}

impl LoadCx {
    pub fn mode(&self) -> BuildMode {
        self.mode
    }

    pub fn options(&self) -> &BTreeMap<String, serde_json::Value> {
        &self.options
    }

    pub fn cancellation(&self) -> &Arc<AtomicBool> {
        &self.cancellation
    }
}

/// Mutable graph-facing state for a transform step.
#[derive(Debug, Default)]
pub struct TransformSession {
    pub dependencies: HashMap<String, ModuleContent>,
    pub omitted_deps: BTreeSet<Utf8PathBuf>,
    pub omit_file: bool,
}

/// Transformer invocation context: arguments, options, and graph access
/// (dependency contents, dependency/file omission).
pub struct TransformCx<'a> {
    pub file_path: &'a str,
    pub args: &'a [String],
    pub argument_values: Option<&'a [serde_json::Value]>,
    pub options: &'a BTreeMap<String, serde_json::Value>,
    session: &'a mut TransformSession,
}

impl<'a> TransformCx<'a> {
    pub fn new(
        file_path: &'a str,
        args: &'a [String],
        options: &'a BTreeMap<String, serde_json::Value>,
        session: &'a mut TransformSession,
    ) -> Self {
        Self {
            file_path,
            args,
            argument_values: None,
            options,
            session,
        }
    }

    pub fn get_dependency(&self, name: &str) -> Option<ModuleContent> {
        self.session.dependencies.get(name).cloned()
    }

    pub fn omit_dependency(&mut self, name: &str) {
        self.session.omitted_deps.insert(Utf8PathBuf::from(name));
    }

    /// Extension hooks may omit only a dependency they declared, spelled as
    /// resolved or relative to the file. One that does not exist has nothing
    /// to omit.
    #[allow(clippy::result_large_err)]
    pub fn omit_resolved_dependency(
        &mut self,
        transformer: &str,
        dependency: &str,
    ) -> Result<(), PipelineError> {
        let resolved = crate::resolve_relative(camino::Utf8Path::new(self.file_path), dependency)
            .map(camino::Utf8PathBuf::into_string)
            .filter(|resolved| self.args.iter().any(|arg| arg == resolved))
            .ok_or_else(|| {
                PipelineError::other(format!(
                    "{}: transformer `@{transformer}` cannot omit undeclared dependency `{dependency}`",
                    self.file_path
                ))
            })?;
        // The dependency map holds exactly the declared files that exist.
        if self.session.dependencies.contains_key(&resolved) {
            self.omit_dependency(&resolved);
        }
        Ok(())
    }

    pub fn omit_file(&mut self) {
        self.session.omit_file = true;
    }
}

/// Encode-time context (output path + loader + mode).
pub struct EncodeCx {
    pub mode: BuildMode,
    pub loader: LoaderId,
    pub path: String,
    /// The project's default encoder, for a plugin encoder that declines a
    /// file.
    pub default: Option<std::sync::Arc<dyn Encoder>>,
}

pub trait Loader: Send + Sync {
    fn id(&self) -> LoaderId;
    fn load(&self, cx: &mut LoadCx, input: &Source) -> Result<LoadOutput, PipelineError>;
}

pub trait Transformer: Send + Sync {
    fn id(&self) -> TransformerId;
    fn resolve_arguments(
        &self,
        _path: &str,
        _arguments: &mut [String],
    ) -> Result<(), PipelineError> {
        Ok(())
    }

    fn transform(
        &self,
        cx: &mut TransformCx<'_>,
        content: ModuleContent,
    ) -> Result<ModuleContent, PipelineError>;
}

pub trait Encoder: Send + Sync {
    fn encode(
        &self,
        cx: &EncodeCx,
        content: &ModuleContent,
    ) -> Result<Option<Vec<u8>>, PipelineError>;

    /// Whether passthrough files reach this encoder; otherwise their
    /// authored bytes are written as they are.
    fn encodes_passthrough(&self) -> bool {
        true
    }
}

/// Host-facing build pipeline: the typed [`PluginRegistry`] plus optional
/// async preparation (script bundling) that runs before a synchronous load.
///
/// Dispatch, cancellation, and profiling all go through [`Self::registry`].
pub trait BuildPipeline: Send + Sync {
    /// Builtin output after transforms and finalizers. Plugin encoders
    /// and byte-for-byte copies follow their own paths.
    fn encode_builtin(
        &self,
        _packs: &std::collections::BTreeMap<String, String>,
        _path: &Utf8Path,
        content: &ModuleContent,
        mode: BuildMode,
    ) -> salp_fs::SharedSource {
        crate::encode_content_shared(content, mode)
    }

    fn registry(&self) -> &PluginRegistry;

    /// `(hits, misses)` of the script preparation cache, for build profiles.
    fn script_cache_profile(&self) -> (usize, usize) {
        (0, 0)
    }

    fn prepare_load<'a>(
        &'a self,
        _fs: &'a dyn ProjectFs,
        _loader: &'a str,
        _path: &'a Utf8Path,
        _bytes: &'a [u8],
        _ctx: &'a PrepareContext<'a>,
    ) -> Pin<Box<dyn Future<Output = Result<PreparedLoad, PipelineError>> + 'a>> {
        Box::pin(async move { Ok(PreparedLoad::default()) })
    }
}

#[derive(Debug, Clone, Default)]
pub struct PreparedLoad {
    /// When `None`, callers should use the original source bytes unchanged.
    pub bytes: Option<Vec<u8>>,
    /// Typed artifacts produced by compiler preparation.
    pub loaded: Option<LoadOutput>,
    pub imports: BTreeSet<Utf8PathBuf>,
    /// Authored modules included in this load's bundle; suppress their separate outputs.
    pub bundled_sources: BTreeSet<Utf8PathBuf>,
    /// The pack manifest that left this script out because it declares no
    /// script module, so nothing could be bundled from it. Empty when the pack
    /// has no manifest at all.
    pub no_script_module: Option<Utf8PathBuf>,
}

impl PreparedLoad {
    /// Complete a prepared load once. Compilation may already supply typed
    /// output; otherwise the registered loader receives the prepared bytes.
    pub fn finish(
        &self,
        registry: &PluginRegistry,
        loader: &str,
        path: &Utf8Path,
        original: &[u8],
        mode: BuildMode,
        options: &BTreeMap<String, serde_json::Value>,
    ) -> Result<LoadOutput, PipelineError> {
        match &self.loaded {
            Some(loaded) => Ok(loaded.clone()),
            None => registry.load(
                loader,
                path,
                self.bytes.as_deref().unwrap_or(original),
                mode,
                options,
            ),
        }
    }
}

pub use salp_fs::SourceLookup;

/// Context passed to [`BuildPipeline::prepare_load`].
pub struct PrepareContext<'a> {
    pub fingerprints: &'a dyn FingerprintLookup,
    pub sources: Option<&'a dyn SourceLookup>,
    pub options: Option<&'a BTreeMap<String, serde_json::Value>>,
    pub mode: BuildMode,
    pub compiler: Option<&'a dyn salp_bundler::Compiler>,
}

impl<'a> PrepareContext<'a> {
    pub fn with_compiler(mut self, compiler: &'a dyn salp_bundler::Compiler) -> Self {
        self.compiler = Some(compiler);
        self
    }
    pub fn with_load(
        mut self,
        mode: BuildMode,
        options: Option<&'a BTreeMap<String, serde_json::Value>>,
        sources: Option<&'a dyn SourceLookup>,
    ) -> Self {
        self.mode = mode;
        self.options = options;
        self.sources = sources;
        self
    }
    pub fn new(fingerprints: &'a dyn FingerprintLookup) -> Self {
        Self {
            fingerprints,
            compiler: None,
            sources: None,
            options: None,
            mode: BuildMode::Debug,
        }
    }
}

#[derive(Debug, Default, Clone, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginHookProfile {
    pub plugin: String,
    pub hook: String,
    pub calls: usize,
    pub total_us: u128,
}

/// Per-generator timing captured by the standard pipeline.
#[derive(Debug, Default, Clone, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GeneratorProfile {
    pub path: String,
    pub setup_us: u128,
    pub compile_us: u128,
    pub execute_us: u128,
}

/// Unified result of running a loader against source bytes.
#[derive(Debug, Clone)]
pub struct LoadOutput {
    pub content: ModuleContent,
    pub transformers: Vec<AppliedTransformer>,
    pub output_path: Utf8PathBuf,
    pub passthrough: bool,
    /// When true, the loaded module is not written (generators omit themselves).
    pub omit: bool,
    /// Virtual child modules produced by generator scripts.
    pub children: Vec<(Utf8PathBuf, LoadOutput)>,
    /// Raw virtual inputs created by plugin load hooks.
    pub virtual_files: Vec<VirtualFileInput>,
    /// Content format from custom loader (for plugin transformer matching).
    pub format: Option<String>,
    /// Detailed timing for generator scripts.
    pub generator_profile: Option<GeneratorProfile>,
}

impl LoadOutput {
    pub fn plain(
        content: ModuleContent,
        transformers: Vec<AppliedTransformer>,
        output_path: Utf8PathBuf,
        passthrough: bool,
    ) -> Self {
        Self {
            content,
            transformers,
            output_path,
            passthrough,
            omit: false,
            children: vec![],
            virtual_files: vec![],
            format: None,
            generator_profile: None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VirtualFileInput {
    pub path: Utf8PathBuf,
    pub bytes: Vec<u8>,
}
