//! [`PluginRegistry`]: typed loader/transformer/encoder map with cancellation and profiling middleware.

use std::borrow::Cow;
use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, LazyLock, Mutex, OnceLock};

use camino::{Utf8Path, Utf8PathBuf};
use salp_project_config::builtins::{BuiltinLoader, BuiltinTransformer};
use salp_project_config::extension::ExtensionLoaders;
use salp_project_config::BuildMode;
use web_time::Instant;

use crate::error::PipelineError;
use crate::spi::{
    BuildPipeline, EncodeCx, LoadCx, Loader, LoaderId, PluginHookProfile, Source, TransformCx,
    Transformer,
};
use crate::{LoadOutput, ModuleContent};

type HookTimings = Arc<Mutex<HashMap<(String, String), (usize, u128)>>>;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RegistrationKind {
    Builtin,
    Plugin,
}

#[derive(Clone)]
struct RegisteredLoader {
    loader: Arc<dyn Loader>,
    kind: RegistrationKind,
    plugin: Option<String>,
}

#[derive(Clone)]
struct RegisteredTransformer {
    transformer: Arc<dyn Transformer>,
    kind: RegistrationKind,
    plugin: Option<String>,
}

#[derive(Clone)]
struct RegisteredFinalizer {
    finalizer: Arc<dyn crate::Finalizer>,
    revision: String,
    plugin: Option<String>,
    files: Option<Arc<crate::FileGlobs>>,
}

#[derive(Clone)]
pub struct PluginRegistry {
    loaders: HashMap<String, RegisteredLoader>,
    transformers: HashMap<String, RegisteredTransformer>,
    finalizers: HashMap<String, RegisteredFinalizer>,
    encoders: HashMap<String, Arc<dyn crate::spi::Encoder>>,
    default_encoder: Option<Arc<dyn crate::spi::Encoder>>,
    builtin_default_encoder: bool,
    cache_key: String,
    project_global: bool,
    project_transformers: bool,
    extension_loaders: Arc<ExtensionLoaders>,
    unlisted_extensions: Arc<UnlistedExtensions>,
    hook_timings: HookTimings,
    profile_enabled: Arc<AtomicBool>,
    pub(crate) cancellation: Arc<AtomicBool>,
    /// What extension transformers accept and read, in manifest order.
    transformer_bindings: Arc<[TransformerBinding]>,
}

/// Extensions of this computer that the project doesn't list, and which of
/// them ran. Others can't build a project that needs one.
#[derive(Debug, Default)]
struct UnlistedExtensions {
    ids: BTreeSet<String>,
    used: Mutex<BTreeSet<String>>,
}

/// An extension transformer's manifest metadata. A transformer runs only
/// where a loader or file requests it.
#[derive(Debug, Clone)]
pub struct TransformerBinding {
    pub name: String,
    pub schemas: salp_project_config::extension::TransformerSchemas,
    /// The compiled `schemas`, supplied by the hook host so the build graph
    /// does not depend on a catalog.
    pub checks: TransformerChecks,
    /// The loader formats the transformer accepts.
    pub formats: Vec<String>,
    /// Run only on files whose text contains one of these strings, however
    /// the transformer was requested, checked before the script is called.
    pub contains: Option<Vec<String>>,
    /// Project files the transformer reads, as globs. They become its
    /// arguments, so they are ordered before it, invalidate it when they
    /// change and are recorded as its inputs.
    pub reads: Option<Arc<globset::GlobSet>>,
}

/// A compiled schema: the first violation's instance path and message.
pub type SchemaCheck =
    Arc<dyn Fn(salp_json::JsonNode<'_>) -> Option<(String, String)> + Send + Sync>;

/// The checks for a transformer's argument array and options object.
#[derive(Clone, Default)]
pub struct TransformerChecks {
    pub arguments: Option<SchemaCheck>,
    pub options: Option<SchemaCheck>,
}

impl std::fmt::Debug for TransformerChecks {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("TransformerChecks")
            .field("arguments", &self.arguments.is_some())
            .field("options", &self.options.is_some())
            .finish()
    }
}

impl TransformerBinding {
    /// Whether a schema-backed request's arguments come from its file slots,
    /// rather than from the files it `reads`.
    pub fn has_file_arguments(&self, values: &[serde_json::Value]) -> bool {
        self.schemas
            .file_argument_indices(values.len())
            .next()
            .is_some()
    }
}

/// Authored input to the manifest's optional `contains` filter.
pub enum TransformerSource<'a> {
    Bytes(&'a [u8]),
    Text(&'a salp_revision::Revision),
}

impl TransformerSource<'_> {
    fn contains(&self, marker: &str) -> bool {
        match self {
            Self::Bytes(bytes) => memchr::memmem::find(bytes, marker.as_bytes()).is_some(),
            Self::Text(text) => text.contains_str(marker),
        }
    }
}

type ListFiles<'a> = Box<dyn FnOnce() -> Cow<'a, [Utf8PathBuf]> + Send + 'a>;

/// Per-build transformer inputs. Only requested bindings list and scan the
/// files, once even when several loaders finish in parallel.
pub struct TransformerReads<'a> {
    registry: &'a PluginRegistry,
    files: LazyLock<Cow<'a, [Utf8PathBuf]>, ListFiles<'a>>,
    matches: BTreeMap<&'a str, OnceLock<Vec<String>>>,
}

impl TransformerReads<'_> {
    /// Apply the manifest rules of every requested transformer: drop the ones
    /// whose `contains` marker `source` lacks, and give a transformer that
    /// `reads` files and got no file arguments the project `files` it reads.
    /// A schema-backed transformer's file arguments are its file slots only.
    pub fn resolve_requested(
        &self,
        transformers: &mut Vec<crate::AppliedTransformer>,
        path: &str,
        source: TransformerSource<'_>,
    ) {
        transformers.retain(|transformer| {
            self.registry
                .transformer_binding(&transformer.name)
                .and_then(|binding| binding.contains.as_ref())
                .is_none_or(|markers| markers.iter().any(|marker| source.contains(marker)))
        });
        for transformer in transformers.iter_mut() {
            let Some(binding) = self.registry.transformer_binding(&transformer.name) else {
                continue;
            };
            // Only file slots make a schema-backed request's arguments
            // files; `resolve_arguments` collects them.
            if binding.schemas.arguments.is_some()
                && transformer
                    .argument_values
                    .as_deref()
                    .is_some_and(|values| !binding.has_file_arguments(values))
            {
                transformer.arguments.clear();
            }
            // Members of the read set must not depend on one another.
            let Some(reads) = &binding.reads else {
                continue;
            };
            if !transformer.arguments.is_empty() || reads.is_match(path) {
                continue;
            }
            transformer.arguments = self.matching_files(&binding.name).to_vec();
        }
    }

    /// The same ordered inputs used to decide whether existing readers must reload.
    pub fn matching_files(&self, name: &str) -> &[String] {
        let Some(reads) = self
            .registry
            .transformer_binding(name)
            .and_then(|binding| binding.reads.as_ref())
        else {
            return &[];
        };
        self.matches[name].get_or_init(|| {
            self.files
                .iter()
                .map(|file| file.as_str())
                .filter(|file| reads.is_match(file))
                .map(str::to_owned)
                .collect()
        })
    }
}

impl Default for PluginRegistry {
    fn default() -> Self {
        Self::empty()
    }
}

impl PluginRegistry {
    pub fn empty() -> Self {
        Self {
            loaders: HashMap::new(),
            transformers: HashMap::new(),
            finalizers: HashMap::new(),
            encoders: HashMap::new(),
            default_encoder: None,
            builtin_default_encoder: false,
            cache_key: "salp-core-v1".into(),
            project_global: false,
            project_transformers: false,
            extension_loaders: Arc::default(),
            unlisted_extensions: Arc::default(),
            hook_timings: Arc::new(Mutex::new(HashMap::new())),
            profile_enabled: Arc::new(AtomicBool::new(false)),
            cancellation: Arc::new(AtomicBool::new(false)),
            transformer_bindings: Arc::from([]),
        }
    }

    pub fn set_transformer_bindings(mut self, bindings: Vec<TransformerBinding>) -> Self {
        self.transformer_bindings = bindings.into();
        self
    }

    pub fn transformer_binding(&self, name: &str) -> Option<&TransformerBinding> {
        self.transformer_bindings
            .iter()
            .find(|binding| binding.name == name)
    }

    /// Share glob matches across all loads from the project files that `files`
    /// lists once a load needs them.
    pub fn prepare_reads<'a>(
        &'a self,
        files: impl FnOnce() -> Cow<'a, [Utf8PathBuf]> + Send + 'a,
    ) -> TransformerReads<'a> {
        TransformerReads {
            registry: self,
            files: LazyLock::new(Box::new(files)),
            matches: self
                .reading_bindings()
                .map(|binding| (binding.name.as_str(), OnceLock::new()))
                .collect(),
        }
    }

    /// Resolve extension arguments before the build graph indexes them.
    pub fn resolve_arguments(
        &self,
        path: &Utf8Path,
        transformer: &mut crate::AppliedTransformer,
    ) -> Result<(), PipelineError> {
        let Some(binding) = self.transformer_binding(&transformer.name) else {
            transformer.argument_values = None;
            return self.resolve_dependency_arguments(path, transformer);
        };
        let mut values = transformer.argument_values.take().unwrap_or_default();
        if let Some(check) = &binding.checks.options {
            validate_transformer_input(binding, path, "options", check, &transformer.options)?;
        }
        let Some(check) = &binding.checks.arguments else {
            return self.resolve_dependency_arguments(path, transformer);
        };
        validate_transformer_input(binding, path, "arguments", check, &values)?;
        let path_slots = binding
            .schemas
            .file_argument_indices(values.len())
            .collect::<Vec<_>>();
        if !path_slots.is_empty() {
            transformer.arguments.clear();
            for &index in &path_slots {
                let argument = values[index]
                    .as_str()
                    .filter(|argument| {
                        !argument.is_empty() && crate::resolve_relative(path, argument).is_some()
                    })
                    .ok_or_else(|| {
                        PipelineError::other(format!(
                            "{path}: transformer `@{}` argument {} needs a project file path",
                            transformer.name,
                            index + 1
                        ))
                    })?;
                transformer.arguments.push(argument.to_owned());
            }
        }
        self.resolve_dependency_arguments(path, transformer)?;
        if !path_slots.is_empty() {
            if path_slots.len() != transformer.arguments.len() {
                return Err(PipelineError::other(format!(
                    "{path}: transformer `@{}` resolved a file argument outside the project",
                    transformer.name
                )));
            }
            for (index, resolved) in path_slots.into_iter().zip(&transformer.arguments) {
                values[index] = serde_json::Value::String(resolved.clone());
            }
        }
        transformer.argument_values = Some(values);
        Ok(())
    }

    fn resolve_dependency_arguments(
        &self,
        path: &Utf8Path,
        transformer: &mut crate::AppliedTransformer,
    ) -> Result<(), PipelineError> {
        let Some(entry) = self
            .transformers
            .get(&transformer.name)
            .filter(|entry| entry.kind == RegistrationKind::Plugin)
        else {
            return Ok(());
        };
        if transformer.arguments.is_empty() {
            return Ok(());
        }
        let source = salp_fs::normalize_slashes(path.as_str());
        let path = Utf8Path::new(&source);
        let mut arguments = Vec::with_capacity(transformer.arguments.len());
        for (index, arg) in transformer.arguments.iter().enumerate() {
            let Some(resolved) = crate::resolve_relative(path, arg) else {
                return Err(PipelineError::other(format!(
                    "{path}: transformer `@{}` argument {} needs a project file path",
                    transformer.name,
                    index + 1
                )));
            };
            arguments.push(resolved.into_string());
        }
        self.check_cancelled()?;
        entry
            .transformer
            .resolve_arguments(path.as_str(), &mut arguments)?;
        self.check_cancelled()?;
        // A resolved argument outside the project is the resolver's error,
        // not an argument to drop and shift the others by.
        transformer.arguments = arguments
            .into_iter()
            .map(|arg| {
                crate::resolve_relative(path, &arg)
                    .map(Utf8PathBuf::into_string)
                    .ok_or_else(|| {
                        PipelineError::other(format!(
                            "{path}: transformer `@{}` resolved an argument to `{arg}`, which is not a project path",
                            transformer.name
                        ))
                    })
            })
            .collect::<Result<_, _>>()?;
        Ok(())
    }

    /// Check that transformer `name` accepts content of `format`. Salp's own
    /// transformers accept every format they can read.
    pub fn check_format(&self, name: &str, format: &str) -> Result<(), PipelineError> {
        match self.transformer_binding(name) {
            Some(binding) if !binding.formats.iter().any(|accepted| accepted == format) => {
                Err(PipelineError::other(format!(
                    "transformer `@{name}` accepts {}, not `{format}`",
                    binding
                        .formats
                        .iter()
                        .map(|format| format!("`{format}`"))
                        .collect::<Vec<_>>()
                        .join(", ")
                )))
            }
            _ => Ok(()),
        }
    }

    /// The bindings that read other project files.
    pub fn reading_bindings(&self) -> impl Iterator<Item = &TransformerBinding> {
        self.transformer_bindings
            .iter()
            .filter(|binding| binding.reads.is_some())
    }

    pub fn with_cancellation(mut self, flag: Arc<AtomicBool>) -> Self {
        self.cancellation = flag;
        self
    }

    pub fn cancellation(&self) -> &Arc<AtomicBool> {
        &self.cancellation
    }

    pub fn set_cache_key(mut self, key: impl Into<String>) -> Self {
        self.cache_key = key.into();
        self
    }

    pub fn set_project_global_hooks(mut self, enabled: bool) -> Self {
        self.project_global = enabled;
        self
    }

    /// Whether extensions add transformers.
    pub fn set_project_transformers(mut self, enabled: bool) -> Self {
        self.project_transformers = enabled;
        self
    }

    pub fn set_extension_loaders(mut self, loaders: ExtensionLoaders) -> Self {
        self.extension_loaders = Arc::new(loaders);
        self
    }

    /// The extensions that are installed for all projects and that the
    /// project doesn't list.
    pub fn set_unlisted_extensions(mut self, ids: BTreeSet<String>) -> Self {
        self.unlisted_extensions = Arc::new(UnlistedExtensions {
            ids,
            used: Mutex::default(),
        });
        self
    }

    /// The unlisted extensions that ran so far.
    pub fn used_unlisted_extensions(&self) -> Vec<String> {
        let used = self.unlisted_extensions.used.lock();
        let used = used.expect("used extensions poisoned");
        used.iter().cloned().collect()
    }

    fn note_extension(&self, extension: Option<&String>) {
        let unlisted = &*self.unlisted_extensions;
        if let Some(id) = extension.filter(|id| unlisted.ids.contains(*id)) {
            let mut used = unlisted.used.lock().expect("used extensions poisoned");
            if !used.contains(id) {
                used.insert(id.clone());
            }
        }
    }

    /// The files that the loaders of extensions read.
    pub fn extension_loaders(&self) -> &ExtensionLoaders {
        &self.extension_loaders
    }

    pub fn register_loader(
        &mut self,
        loader: Arc<dyn Loader>,
        kind: RegistrationKind,
        plugin: Option<String>,
    ) {
        let id = loader.id().as_str().to_owned();
        // An encoder belongs to the loader registration it was installed with.
        self.encoders.remove(&id);
        self.loaders.insert(
            id,
            RegisteredLoader {
                loader,
                kind,
                plugin,
            },
        );
    }

    pub fn register_transformer(
        &mut self,
        transformer: Arc<dyn Transformer>,
        kind: RegistrationKind,
        plugin: Option<String>,
    ) {
        let id = transformer.id().as_str().to_owned();
        self.transformers.insert(
            id,
            RegisteredTransformer {
                transformer,
                kind,
                plugin,
            },
        );
    }

    /// Register a finalizer; `files` are the globs its manifest declares.
    pub fn register_finalizer(
        &mut self,
        finalizer: Arc<dyn crate::Finalizer>,
        revision: String,
        plugin: Option<String>,
        files: Option<Arc<crate::FileGlobs>>,
    ) {
        self.finalizers.insert(
            finalizer.id(),
            RegisteredFinalizer {
                finalizer,
                revision,
                plugin,
                files,
            },
        );
    }

    pub fn finalizer_revision(&self, name: &str) -> Option<&str> {
        self.finalizers
            .get(name)
            .map(|entry| entry.revision.as_str())
    }

    pub fn is_builtin_finalizer(&self, name: &str) -> bool {
        self.finalizers
            .get(name)
            .is_some_and(|entry| entry.plugin.is_none())
    }

    /// The files finalizer `name` sees by default; every file when `None`.
    pub fn finalizer_files(&self, name: &str) -> Option<&crate::FileGlobs> {
        self.finalizers.get(name)?.files.as_deref()
    }

    pub fn finalize(
        &self,
        name: &str,
        cx: &mut crate::FinalizeCx<'_>,
    ) -> Result<Vec<crate::FinalizedFile>, PipelineError> {
        self.check_cancelled()?;
        let entry = self
            .finalizers
            .get(name)
            .ok_or_else(|| PipelineError::other(format!("unknown finalizer `{name}`")))?;
        let hook_label = match &entry.plugin {
            Some(plugin) => format!("plugin/{plugin}"),
            None => format!("builtin/{name}"),
        };
        self.note_extension(entry.plugin.as_ref());
        let started = Instant::now();
        let files = entry.finalizer.finalize(cx)?;
        self.check_cancelled()?;
        self.record_hook(&hook_label, "finalize", started);
        Ok(files)
    }

    pub fn register_encoder(
        &mut self,
        loader: impl Into<String>,
        encoder: Arc<dyn crate::spi::Encoder>,
    ) {
        self.encoders.insert(loader.into(), encoder);
    }

    /// Mark the standard encoder whose byte semantics are shared with retained build queries.
    pub fn set_builtin_default_encoder(&mut self, encoder: Arc<dyn crate::spi::Encoder>) {
        self.default_encoder = Some(encoder);
        self.builtin_default_encoder = true;
    }

    /// Capabilities belong to the selected implementation, including overrides.
    pub fn builtin_loader(&self, name: &str) -> Option<BuiltinLoader> {
        let builtin = BuiltinLoader::from_name(name)?;
        if builtin == BuiltinLoader::Passthrough && !self.has_plugin_loader(name) {
            return Some(builtin);
        }
        self.loaders
            .get(name)
            .filter(|entry| entry.kind == RegistrationKind::Builtin)
            .map(|_| builtin)
    }

    pub fn builtin_transformer(&self, name: &str) -> Option<BuiltinTransformer> {
        self.transformers
            .get(name)
            .filter(|entry| entry.kind == RegistrationKind::Builtin)
            .and_then(|_| BuiltinTransformer::from_name(name))
    }

    pub fn is_builtin_loader(&self, name: &str) -> bool {
        self.loaders
            .get(name)
            .is_some_and(|entry| entry.kind == RegistrationKind::Builtin)
    }

    /// Whether a passthrough file of `loader` is written as authored, never
    /// reaching an encoder.
    pub fn copies_passthrough(&self, loader: &str) -> bool {
        self.encoders
            .get(loader)
            .is_none_or(|encoder| !encoder.encodes_passthrough())
    }

    pub fn uses_builtin_encoder(&self, loader: &str) -> bool {
        self.builtin_default_encoder && !self.encoders.contains_key(loader)
    }

    pub(crate) fn has_plugin_loader(&self, name: &str) -> bool {
        self.loaders
            .get(name)
            .is_some_and(|entry| entry.kind == RegistrationKind::Plugin)
    }

    /// Whether a transformer named `name` is registered.
    pub fn has_transformer(&self, name: &str) -> bool {
        self.transformers.contains_key(name)
    }

    pub fn is_builtin_transformer(&self, name: &str) -> bool {
        self.transformers
            .get(name)
            .is_some_and(|entry| entry.kind == RegistrationKind::Builtin)
    }

    pub fn has_project_transformers(&self) -> bool {
        self.project_transformers
    }

    pub fn has_project_global_hooks(&self) -> bool {
        self.project_global
    }

    pub fn cache_key(&self) -> &str {
        &self.cache_key
    }

    pub fn check_cancelled(&self) -> Result<(), PipelineError> {
        if self.cancellation.load(Ordering::Acquire) {
            Err(PipelineError::Cancelled)
        } else {
            Ok(())
        }
    }

    pub fn set_profile_enabled(&self, enabled: bool) {
        self.profile_enabled.store(enabled, Ordering::Relaxed);
        if enabled {
            self.hook_timings
                .lock()
                .expect("hook timings poisoned")
                .clear();
        }
    }

    pub fn hook_profile(&self) -> Vec<PluginHookProfile> {
        let mut profile: Vec<_> = self
            .hook_timings
            .lock()
            .expect("hook timings poisoned")
            .iter()
            .map(|((plugin, hook), (calls, total_us))| PluginHookProfile {
                plugin: plugin.clone(),
                hook: hook.clone(),
                calls: *calls,
                total_us: *total_us,
            })
            .collect();
        profile.sort_by(|a, b| {
            b.total_us
                .cmp(&a.total_us)
                .then_with(|| a.plugin.cmp(&b.plugin))
        });
        profile
    }

    fn record_hook(&self, plugin: &str, hook: &str, started: Instant) {
        if self.profile_enabled.load(Ordering::Relaxed) {
            let elapsed = started.elapsed().as_micros();
            let mut timings = self.hook_timings.lock().expect("hook timings poisoned");
            let entry = timings.entry((plugin.into(), hook.into())).or_default();
            entry.0 += 1;
            entry.1 += elapsed;
        }
    }

    fn registered_loader(&self, loader: &str) -> Result<&RegisteredLoader, PipelineError> {
        self.loaders
            .get(loader)
            .ok_or_else(|| PipelineError::other(match loader {
                "typescript" => "unknown loader `typescript`; use `script`, with `\"options\": { \"bundle\": false }` to build each file on its own".into(),
                _ => format!("unknown loader `{loader}`. If an extension provides it, add that to the project in the Extensions view or with `salp extension add`"),
            }))
    }

    /// The error of a build that uses `loader` when there is none.
    pub fn require_loader(&self, loader: &str) -> Result<(), PipelineError> {
        self.registered_loader(loader).map(|_| ())
    }

    pub fn load(
        &self,
        loader: &str,
        path: &Utf8Path,
        bytes: &[u8],
        mode: BuildMode,
        options: &BTreeMap<String, serde_json::Value>,
    ) -> Result<LoadOutput, PipelineError> {
        self.check_cancelled()?;
        let entry = self.registered_loader(loader)?;
        let hook_label = match &entry.plugin {
            Some(plugin) => format!("plugin/{plugin}"),
            None => format!("builtin/{loader}"),
        };
        self.note_extension(entry.plugin.as_ref());
        let started = Instant::now();
        let mut cx = LoadCx {
            mode,
            options: options.clone(),
            cancellation: self.cancellation.clone(),
        };
        let loaded = match entry
            .loader
            .load(&mut cx, &Source::new(path.to_owned(), bytes.to_vec()))
        {
            Ok(loaded) => loaded,
            Err(_error) if self.cancellation.load(Ordering::Acquire) => {
                return Err(PipelineError::Cancelled);
            }
            Err(error) => return Err(error),
        };
        self.check_cancelled()?;
        self.record_hook(&hook_label, "load", started);
        Ok(loaded)
    }

    pub fn transform(
        &self,
        name: &str,
        content: ModuleContent,
        cx: &mut TransformCx<'_>,
    ) -> Result<ModuleContent, PipelineError> {
        self.check_cancelled()?;
        let entry = self
            .transformers
            .get(name)
            .ok_or_else(|| PipelineError::other(unknown_transformer(name)))?;
        let hook_label = match &entry.plugin {
            Some(plugin) => format!("plugin/{plugin}"),
            None => format!("builtin/{name}"),
        };
        self.note_extension(entry.plugin.as_ref());
        let started = Instant::now();
        let result = entry.transformer.transform(cx, content)?;
        self.check_cancelled()?;
        self.record_hook(&hook_label, "apply", started);
        Ok(result)
    }

    pub fn encode_for(
        &self,
        loader: &str,
        path: &str,
        content: &ModuleContent,
        mode: BuildMode,
    ) -> Result<Option<Vec<u8>>, PipelineError> {
        self.check_cancelled()?;
        let encode_cx = EncodeCx {
            mode,
            loader: LoaderId::new(loader),
            path: path.to_owned(),
            default: self.default_encoder.clone(),
        };
        let plugin_encoder = self.encoders.get(loader);
        let hook_label = match plugin_encoder
            .and_then(|_| self.loaders.get(loader))
            .and_then(|entry| entry.plugin.as_deref())
        {
            Some(plugin) => format!("plugin/{plugin}"),
            None => format!("builtin/{loader}"),
        };
        let started = Instant::now();
        let encoder = plugin_encoder
            .or(self.default_encoder.as_ref())
            .ok_or_else(|| PipelineError::other(format!("no encoder registered for `{loader}`")))?;
        let result = encoder.encode(&encode_cx, content)?;
        self.record_hook(&hook_label, "encode", started);
        Ok(result)
    }
}

/// The error for a transformer no one registered.
pub fn unknown_transformer(name: &str) -> String {
    format!("unknown transformer `@{name}`")
}

fn validate_transformer_input(
    binding: &TransformerBinding,
    path: &Utf8Path,
    kind: &str,
    check: &SchemaCheck,
    value: &impl serde::Serialize,
) -> Result<(), PipelineError> {
    let source = serde_json::to_string(value).expect("transformer inputs are JSON");
    let document = salp_json::JsonDocument::parse(source);
    let instance = document.root().expect("serialized transformer input");
    if let Some((instance_path, message)) = check(instance) {
        return Err(PipelineError::other(format!(
            "{path}: transformer `@{}` {kind}{instance_path}: {message}",
            binding.name
        )));
    }
    Ok(())
}

impl BuildPipeline for PluginRegistry {
    fn registry(&self) -> &PluginRegistry {
        self
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn invalid_plugin_paths_cannot_shift_positional_arguments() {
        struct Pair;
        impl Transformer for Pair {
            fn id(&self) -> crate::TransformerId {
                crate::TransformerId("pair".into())
            }

            fn transform(
                &self,
                _: &mut TransformCx<'_>,
                content: ModuleContent,
            ) -> Result<ModuleContent, PipelineError> {
                Ok(content)
            }
        }
        let mut registry = PluginRegistry::empty();
        registry.register_transformer(Arc::new(Pair), RegistrationKind::Plugin, None);
        let path = Utf8Path::new("BP/main.json");
        let mut loaded = crate::load_json(
            path,
            b"/** @pair(/bad.json,./b.json) */\n{}",
            BuildMode::Production,
            &Default::default(),
        )
        .unwrap();
        let request = &mut loaded.transformers[0];
        let error = registry
            .resolve_arguments(path, request)
            .unwrap_err()
            .to_string();
        assert!(
            error.contains("@pair") && error.contains("argument 1"),
            "{error}"
        );
        assert_eq!(request.arguments, ["/bad.json", "./b.json"]);
        request.arguments[0] = "./a.json".into();
        request.arguments[1] = "/bad.json".into();
        let error = registry
            .resolve_arguments(path, request)
            .unwrap_err()
            .to_string();
        assert!(error.contains("argument 2"), "{error}");
        assert_eq!(request.arguments, ["./a.json", "/bad.json"]);
        request.arguments[1] = "./b.json".into();
        registry.resolve_arguments(path, request).unwrap();
        assert_eq!(request.arguments, ["BP/a.json", "BP/b.json"]);
    }

    #[test]
    fn transformer_reads_are_lazy_and_scoped_to_the_file_list() {
        let binding = TransformerBinding {
            name: "reader".into(),
            schemas: Default::default(),
            checks: Default::default(),
            formats: vec!["json".into()],
            contains: Some(vec!["@use".into()]),
            reads: Some(Arc::new(
                globset::GlobSetBuilder::new()
                    .add(globset::Glob::new("shared/*.json").unwrap())
                    .build()
                    .unwrap(),
            )),
        };
        let request = crate::AppliedTransformer {
            name: binding.name.clone(),
            arguments: Vec::new(),
            argument_values: None,
            options: Default::default(),
        };
        let registry = PluginRegistry::empty().set_transformer_bindings(vec![binding]);
        let files = ["shared/b.json", "main.json", "shared/a.json"].map(Utf8PathBuf::from);
        let reads = registry.prepare_reads(|| files.as_slice().into());
        let mut applied = vec![request.clone()];
        reads.resolve_requested(
            &mut applied,
            "main.json",
            TransformerSource::Bytes(b"no marker"),
        );
        assert!(applied.is_empty());
        applied.push(request.clone());
        reads.resolve_requested(
            &mut applied,
            "shared/a.json",
            TransformerSource::Bytes(b"@use"),
        );
        assert!(applied[0].arguments.is_empty());
        assert!(reads.matches["reader"].get().is_none());
        for path in ["main.json", "other.json"] {
            let mut applied = vec![request.clone()];
            reads.resolve_requested(&mut applied, path, TransformerSource::Bytes(b"@use"));
            assert_eq!(applied[0].arguments, ["shared/b.json", "shared/a.json"]);
        }
        let mut applied = vec![request];
        registry
            .prepare_reads(|| files[1..].into())
            .resolve_requested(&mut applied, "main.json", TransformerSource::Bytes(b"@use"));
        assert_eq!(applied[0].arguments, ["shared/a.json"]);
    }
}
