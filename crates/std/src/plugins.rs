//! Load and invoke deterministic extension hooks.

use salp_cache::digest_hex;
use salp_syntax::Order as _;
use sha2::{Digest, Sha256};
use std::collections::{BTreeSet, HashMap};
#[cfg(any(feature = "native-quickjs", feature = "wasm"))]
use std::sync::atomic::Ordering;
use std::sync::{atomic::AtomicBool, Arc};

use camino::{Utf8Path, Utf8PathBuf};
use futures_util::future::{join, join5, join_all, try_join_all};
use salp_extension_host::{CompiledModules, ExtensionError, ExtensionModule, LanguageDefinition};
use salp_fs::{FsError, ProjectFs};
use salp_json::parse_transformer_statements;

use crate::language_loader::LanguageLoader;
use crate::wasm_hooks::{WasmFinalizer, WasmLoader, WasmTransformer};
#[cfg(any(feature = "native-quickjs", feature = "wasm"))]
use salp_pipeline::EncodeCx;
#[cfg(any(feature = "native-quickjs", feature = "wasm"))]
use salp_pipeline::VirtualFileInput;
use salp_pipeline::{
    discover_build_extensions, resolve_plugin_path, DiscoveredExtension, LoadCx, LoadOutput,
    Loader, LoaderId, ModuleContent, PipelineError, PluginRegistry as PipelineRegistry,
    RegistrationKind, Source, TransformCx, Transformer, TransformerId,
};
use salp_pipeline::{AppliedTransformer, FileGlobs, FinalizedFile, Finalizer};
use salp_project_config::extension::{ExtensionLoaders, ExtensionTransformer};
use salp_script::ScriptError;
#[cfg(any(feature = "native-quickjs", feature = "wasm"))]
use salp_script::ScriptValue;
#[cfg(any(feature = "native-quickjs", feature = "wasm"))]
use salp_script::VirtualFile;
#[cfg(any(feature = "native-quickjs", feature = "wasm"))]
use salp_script::{InvocationContext, JavaScriptHost};
#[cfg(any(feature = "native-quickjs", feature = "wasm"))]
use serde_json::Value;

/// Engine-only fields are compiled out when no JavaScript runtime is enabled;
/// the hooks still register so plugin names resolve and report the missing
/// runtime instead of "unknown loader".
#[derive(Clone)]
struct JavaScriptLoader {
    name: String,
    plugin: String,
    source: Arc<String>,
    #[cfg(any(feature = "native-quickjs", feature = "wasm"))]
    exports: Arc<BTreeSet<String>>,
    #[cfg(any(feature = "native-quickjs", feature = "wasm"))]
    path: Utf8PathBuf,
    #[cfg(any(feature = "native-quickjs", feature = "wasm"))]
    format: String,
}

/// What a transformer's manifest entry says, whatever it is written in.
#[derive(Clone)]
struct TransformerMeta {
    schemas: salp_project_config::extension::TransformerSchemas,
    checks: salp_pipeline::TransformerChecks,
    plugin: String,
    formats: Vec<String>,
    contains: Option<Vec<String>>,
    reads: Option<Arc<globset::GlobSet>>,
}

impl TransformerMeta {
    fn new(plugin: &str, entry: &ExtensionTransformer) -> Result<Self, PipelineError> {
        let schemas = entry.schemas();
        let check = |schema: &Option<serde_json::Value>| {
            schema.clone().map(|schema| {
                let schema = salp_bedrock_catalog::InlineSchema::new(schema);
                Arc::new(move |instance: salp_json::JsonNode<'_>| {
                    schema
                        .validate(instance)
                        .into_iter()
                        .next()
                        .map(|error| (error.instance_path, error.message))
                }) as salp_pipeline::SchemaCheck
            })
        };
        Ok(Self {
            plugin: plugin.to_owned(),
            checks: salp_pipeline::TransformerChecks {
                arguments: check(&schemas.arguments),
                options: check(&schemas.options),
            },
            schemas,
            formats: entry.formats.clone(),
            contains: entry.contains.clone(),
            reads: entry
                .reads
                .as_deref()
                .map(|globs| compile_globs("reads", globs))
                .transpose()?,
        })
    }
}

#[derive(Clone)]
struct JavaScriptTransformer {
    meta: TransformerMeta,
    source: Arc<String>,
    #[cfg(any(feature = "native-quickjs", feature = "wasm"))]
    exports: Arc<BTreeSet<String>>,
    #[cfg(any(feature = "native-quickjs", feature = "wasm"))]
    path: Utf8PathBuf,
}

/// A finalizer's manifest entry and its hook.
#[derive(Clone)]
struct FinalizerEntry {
    plugin: String,
    revision: String,
    files: Option<Arc<FileGlobs>>,
    hook: FinalizerHook,
}

#[derive(Clone)]
enum FinalizerHook {
    Script {
        #[cfg(any(feature = "native-quickjs", feature = "wasm"))]
        source: Arc<String>,
        #[cfg(any(feature = "native-quickjs", feature = "wasm"))]
        path: Utf8PathBuf,
    },
    Wasm(ExtensionModule),
}

/// A loader exported by a WebAssembly guest.
#[derive(Clone)]
struct WasmLoaderEntry {
    plugin: String,
    encode: bool,
    module: ExtensionModule,
    format: String,
}

/// A transformer exported by a WebAssembly guest.
#[derive(Clone)]
struct WasmTransformerEntry {
    meta: TransformerMeta,
    module: ExtensionModule,
}

#[derive(Clone)]
struct LintRuleEntry {
    id: String,
    name: String,
    path: Utf8PathBuf,
    severity: String,
    /// The files it checks; `None` checks every file.
    files: Option<Arc<globset::GlobSet>>,
    hook: LintHook,
}

#[derive(Clone)]
enum LintHook {
    Script {
        #[cfg(any(feature = "native-quickjs", feature = "wasm"))]
        source: Arc<String>,
    },
    Wasm(ExtensionModule),
    /// The hook failed to load: linting reports why; builds never run it.
    Unavailable(String),
}

impl LintRuleEntry {
    fn checks(&self, file_path: &str) -> bool {
        self.files
            .as_ref()
            .is_none_or(|files| files.is_match(file_path))
    }
}

#[derive(Debug, Clone)]
pub(crate) struct PreparedScript {
    pub source: String,
    pub dependencies: BTreeSet<Utf8PathBuf>,
    pub absent: BTreeSet<Utf8PathBuf>,
}

#[derive(Debug, Clone)]
pub struct PluginLintFinding {
    pub rule_id: String,
    pub severity: String,
    pub message: String,
    pub span: Option<(usize, usize)>,
    pub replacement: Option<String>,
}

/// Project plugin set layered over the built-in registrations.
///
/// Every JavaScript loader, transformer, and encoder is registered on the
/// shared [`salp_pipeline::PluginRegistry`]; the maps here only retain hook
/// metadata needed for cache keys, lint rules, and re-registration.
#[derive(Clone)]
pub struct PluginRegistry {
    pipeline: PipelineRegistry,
    js_loaders: HashMap<String, JavaScriptLoader>,
    js_transformers: HashMap<String, JavaScriptTransformer>,
    wasm_transformers: HashMap<String, WasmTransformerEntry>,
    wasm_loaders: HashMap<String, WasmLoaderEntry>,
    finalizers: HashMap<String, FinalizerEntry>,
    /// Guests loaded so far, by path, so one `.wasm` file loads once.
    guests: HashMap<Utf8PathBuf, (ExtensionModule, Arc<String>)>,
    transformer_order: Vec<String>,
    rules: Vec<LintRuleEntry>,
    language_loaders: Vec<LanguageLoaderEntry>,
    cache_sources: Vec<Arc<String>>,
    cache_metadata: Vec<String>,
}

impl Default for PluginRegistry {
    fn default() -> Self {
        let mut pipeline = PipelineRegistry::empty();
        crate::builtins::register_builtins(&mut pipeline);
        Self {
            pipeline,
            js_loaders: HashMap::new(),
            js_transformers: HashMap::new(),
            wasm_transformers: HashMap::new(),
            wasm_loaders: HashMap::new(),
            finalizers: HashMap::new(),
            guests: HashMap::new(),
            transformer_order: Vec::new(),
            rules: Vec::new(),
            language_loaders: Vec::new(),
            cache_sources: Vec::new(),
            cache_metadata: Vec::new(),
        }
    }
}

impl PluginRegistry {
    pub fn pipeline(&self) -> &PipelineRegistry {
        &self.pipeline
    }

    pub fn with_cancellation(mut self, flag: Arc<AtomicBool>) -> Self {
        self.pipeline = self.pipeline.with_cancellation(flag);
        // Hooks capture the flag at registration time.
        self.register_js_hooks();
        self
    }

    pub async fn load(fs: &dyn ProjectFs) -> Result<Self, PipelineError> {
        // Discover project extensions while bundled hooks are already compiling.
        let (plugins, bundled) =
            join(discover_build_extensions(fs), prepare_bundled_plugins()).await;
        let plugins = plugins?;
        let bundled = bundled?;
        let project = prepare_plugins(fs, &plugins, false).await?;
        Self::assemble(bundled, project)
    }

    pub async fn load_lint(fs: &dyn ProjectFs) -> Result<Self, PipelineError> {
        let (plugins, bundled) = join(discover_build_extensions(fs), prepare_bundled_lint()).await;
        let plugins = plugins?;
        let (bundled_plugins, bundled_lint) = bundled?;
        let project_lint = prepare_lint_plugins(fs, &plugins).await?;
        let mut registry = Self::default();
        registry.apply_lint_plugins(&bundled_plugins, bundled_lint)?;
        registry.apply_lint_plugins(&plugins, project_lint)?;
        registry.pipeline = registry
            .pipeline
            .clone()
            .set_cache_key(registry.compute_cache_key());
        Ok(registry)
    }

    pub async fn from_plugins(
        fs: &dyn ProjectFs,
        plugins: &[DiscoveredExtension],
    ) -> Result<Self, PipelineError> {
        let (bundled, project) = join(
            prepare_bundled_plugins(),
            prepare_plugins(fs, plugins, false),
        )
        .await;
        Self::assemble(bundled?, project?)
    }

    fn assemble(
        bundled: PreparedPluginBatch,
        project: PreparedPluginBatch,
    ) -> Result<Self, PipelineError> {
        let mut registry = Self::default();
        let project_transformers = project
            .plugins
            .iter()
            .any(|prepared| !prepared.plugin.manifest.contributes.transformers.is_empty());
        let mut loaders = ExtensionLoaders::default();
        for prepared in bundled.plugins.iter().chain(&project.plugins) {
            loaders.add(&prepared.plugin.manifest);
        }
        let mut project_global = registry.apply_prepared_batch(bundled, true)?;
        project_global |= registry.apply_prepared_batch(project, false)?;
        registry.pipeline = registry
            .pipeline
            .clone()
            .set_cache_key(registry.compute_cache_key())
            .set_project_global_hooks(project_global)
            .set_project_transformers(project_transformers)
            .set_extension_loaders(loaders);
        registry.register_js_hooks();
        Ok(registry)
    }

    /// Merge prepared plugin hooks in manifest order so later extensions
    /// replace earlier loaders, transformers and finalizers by name while
    /// keeping cache-key inputs deterministic.
    fn apply_prepared_batch(
        &mut self,
        mut batch: PreparedPluginBatch,
        bundled: bool,
    ) -> Result<bool, PipelineError> {
        let registry = self;
        let mut project_global = false;
        for prepared in batch.plugins {
            let plugin = &prepared.plugin;
            project_global |= plugin.manifest.project_global;
            registry.push_metadata(plugin);
            let mut js_loaders = prepared.js_loaders.into_iter();
            for entry in &plugin.manifest.contributes.loaders {
                // A later extension's loader replaces an earlier one.
                registry.js_loaders.remove(&entry.name);
                registry.wasm_loaders.remove(&entry.name);
                registry
                    .language_loaders
                    .retain(|loader| loader.name != entry.name);
                // A loader's format defaults to its name.
                let format = entry.format.clone().unwrap_or_else(|| entry.name.clone());
                if let Some(language) = &entry.language {
                    let language =
                        registry.take_language(plugin, language, bundled, &mut batch.guests)?;
                    registry.language_loaders.push(LanguageLoaderEntry {
                        name: entry.name.clone(),
                        plugin: plugin.manifest.id.clone(),
                        language,
                        format: format.clone(),
                    });
                    continue;
                }
                let hook = entry
                    .path
                    .as_deref()
                    .expect("manifest loaders have a path or language");
                let path = resolve_plugin_path(&plugin.root, hook);
                if path.extension() == Some("wasm") {
                    let module = registry.take_guest(&path, &mut batch.guests)?;
                    registry.wasm_loaders.insert(
                        entry.name.clone(),
                        WasmLoaderEntry {
                            plugin: plugin.manifest.id.clone(),
                            encode: entry.encode,
                            module,
                            format,
                        },
                    );
                    continue;
                }
                let HookSource {
                    source,
                    #[cfg(any(feature = "native-quickjs", feature = "wasm"))]
                    exports,
                    ..
                } = js_loaders.next().expect("prepared JS loader");
                registry.js_loaders.insert(
                    entry.name.clone(),
                    JavaScriptLoader {
                        name: entry.name.clone(),
                        plugin: plugin.manifest.id.clone(),
                        source,
                        #[cfg(any(feature = "native-quickjs", feature = "wasm"))]
                        exports,
                        #[cfg(any(feature = "native-quickjs", feature = "wasm"))]
                        path,
                        #[cfg(any(feature = "native-quickjs", feature = "wasm"))]
                        format: format.clone(),
                    },
                );
            }
            let mut js_transformers = prepared.js_transformers.into_iter();
            for entry in &plugin.manifest.contributes.transformers {
                let meta = TransformerMeta::new(&plugin.manifest.id, entry)?;
                let path = resolve_plugin_path(&plugin.root, &entry.path);
                if !registry.transformer_order.contains(&entry.name) {
                    registry.transformer_order.push(entry.name.clone());
                }
                // A later extension's transformer replaces an earlier one.
                registry.js_transformers.remove(&entry.name);
                registry.wasm_transformers.remove(&entry.name);
                if path.extension() == Some("wasm") {
                    let module = registry.take_guest(&path, &mut batch.guests)?;
                    // Resolving no arguments only looks the transformer up,
                    // so a misspelled name fails here once, not per file.
                    if module
                        .resolve_transformer(&entry.name, "", &[], None)
                        .is_err()
                    {
                        return Err(PipelineError::other(format!(
                            "extension `{}`: {path} does not export transformer `{}`",
                            plugin.manifest.id, entry.name
                        )));
                    }
                    registry
                        .wasm_transformers
                        .insert(entry.name.clone(), WasmTransformerEntry { meta, module });
                    continue;
                }
                let HookSource {
                    source,
                    #[cfg(any(feature = "native-quickjs", feature = "wasm"))]
                    exports,
                    ..
                } = js_transformers.next().expect("prepared JS transformer");
                registry.js_transformers.insert(
                    entry.name.clone(),
                    JavaScriptTransformer {
                        meta,
                        source,
                        #[cfg(any(feature = "native-quickjs", feature = "wasm"))]
                        exports,
                        #[cfg(any(feature = "native-quickjs", feature = "wasm"))]
                        path,
                    },
                );
            }
            let mut js_finalizers = prepared.js_finalizers.into_iter();
            for entry in &plugin.manifest.contributes.finalizers {
                let files = entry
                    .files
                    .as_deref()
                    .map(FileGlobs::new)
                    .transpose()?
                    .map(Arc::new);
                let path = resolve_plugin_path(&plugin.root, &entry.path);
                let (hook, code) = if path.extension() == Some("wasm") {
                    let module = registry.take_guest(&path, &mut batch.guests)?;
                    let (_, digest) = &registry.guests[&path];
                    (FinalizerHook::Wasm(module), digest.as_str().to_owned())
                } else {
                    let HookSource { source, .. } =
                        js_finalizers.next().expect("prepared JS finalizer");
                    let code = digest_hex(Sha256::digest(source.as_bytes()));
                    (
                        FinalizerHook::Script {
                            #[cfg(any(feature = "native-quickjs", feature = "wasm"))]
                            source,
                            #[cfg(any(feature = "native-quickjs", feature = "wasm"))]
                            path,
                        },
                        code,
                    )
                };
                let globs = serde_json::to_string(&entry.files).expect("glob strings");
                let revision = salp_cache::fingerprint([
                    plugin.manifest.id.as_bytes(),
                    entry.name.as_bytes(),
                    globs.as_bytes(),
                    code.as_bytes(),
                ]);
                registry.cache_sources.push(Arc::new(revision.clone()));
                // A later extension's finalizer replaces an earlier one.
                registry.finalizers.insert(
                    entry.name.clone(),
                    FinalizerEntry {
                        revision,
                        plugin: plugin.manifest.id.clone(),
                        files,
                        hook,
                    },
                );
            }
            registry.apply_prepared_rules(plugin, prepared.js_rules, &mut batch.guests)?;
            registry.cache_sources.extend(prepared.sources);
        }
        Ok(project_global)
    }

    fn apply_lint_plugins(
        &mut self,
        plugins: &[DiscoveredExtension],
        mut batch: PreparedLintBatch,
    ) -> Result<(), PipelineError> {
        for (plugin, prepared) in plugins.iter().zip(batch.plugins) {
            self.push_metadata(plugin);
            self.apply_prepared_rules(plugin, prepared.js_rules, &mut batch.guests)?;
            self.cache_sources.extend(prepared.sources);
        }
        Ok(())
    }

    fn apply_prepared_rules(
        &mut self,
        plugin: &DiscoveredExtension,
        js_rules: Vec<Result<HookSource, String>>,
        prepared_guests: &mut HashMap<Utf8PathBuf, PreparedGuestResult>,
    ) -> Result<(), PipelineError> {
        let mut js_rules = js_rules.into_iter();
        for entry in &plugin.manifest.contributes.rules {
            let path = resolve_plugin_path(&plugin.root, &entry.path);
            let hook = if path.extension() == Some("wasm") {
                self.take_guest(&path, prepared_guests)
                    .map(LintHook::Wasm)
                    .map_err(|error| error.to_string())
            } else {
                js_rules.next().expect("prepared JS rule").map(|hook| {
                    // Without a JavaScript runtime the source is unused.
                    let _ = &hook;
                    LintHook::Script {
                        #[cfg(any(feature = "native-quickjs", feature = "wasm"))]
                        source: hook.source,
                    }
                })
            };
            // A broken rule must not stop a build, which never lints.
            let hook = hook.unwrap_or_else(LintHook::Unavailable);
            self.rules.push(LintRuleEntry {
                id: format!("{}/{}", plugin.manifest.id, entry.name),
                name: entry.name.clone(),
                path,
                severity: entry.severity.clone().unwrap_or_else(|| "warning".into()),
                files: entry
                    .files
                    .as_deref()
                    .map(|globs| compile_globs("files", globs))
                    .transpose()?,
                hook,
            });
        }
        Ok(())
    }

    /// The language `id` of `plugin`: linked into Salp, or its prepared guest file.
    fn take_language(
        &mut self,
        plugin: &DiscoveredExtension,
        id: &str,
        bundled: bool,
        prepared_guests: &mut HashMap<Utf8PathBuf, PreparedGuestResult>,
    ) -> Result<Arc<LanguageDefinition>, PipelineError> {
        let extension = &plugin.manifest.id;
        if bundled {
            let language = salp_bundled_extensions::languages()
                .iter()
                .find(|language| language.extension == *extension && language.contribution.id == id)
                .expect("bundled languages are linked");
            // A linked parser has no bytes to hash: its manifest version
            // stands for it, and changing the parser bumps that version.
            self.cache_sources.push(Arc::new(format!(
                "linked:{extension}:{id}:{}",
                plugin.manifest.version
            )));
            return Ok(Arc::clone(language));
        }
        let contribution = plugin
            .manifest
            .contributes
            .languages
            .iter()
            .find(|language| language.id == id && language.path.is_some())
            .expect("manifests validate loader languages")
            .clone();
        let path = resolve_plugin_path(
            &plugin.root,
            contribution
                .path
                .as_deref()
                .expect("validated language loader"),
        );
        let module = self
            .take_guest(&path, prepared_guests)
            .map_err(|error| PipelineError::other(format!("language `{id}` of {error}")))?;
        Ok(Arc::new(LanguageDefinition {
            extension: extension.clone(),
            contribution,
            module,
        }))
    }

    /// Record a prepared guest into `self.guests` and `self.cache_sources` once.
    fn take_guest(
        &mut self,
        path: &Utf8Path,
        prepared_guests: &mut HashMap<Utf8PathBuf, PreparedGuestResult>,
    ) -> Result<ExtensionModule, PipelineError> {
        if let Some((module, _)) = self.guests.get(path) {
            return Ok(module.clone());
        }
        match prepared_guests
            .get(path)
            .expect("guest was prepared ahead of merge")
        {
            Ok((module, digest)) => {
                self.cache_sources.push(Arc::clone(digest));
                self.guests
                    .insert(path.to_owned(), (module.clone(), Arc::clone(digest)));
                Ok(module.clone())
            }
            Err(error) => Err(PipelineError::other(error.clone())),
        }
    }

    fn register_wasm_hooks(&mut self) {
        for (name, entry) in &self.wasm_loaders {
            let hook = Arc::new(WasmLoader {
                name: name.clone(),
                module: entry.module.clone(),
                format: entry.format.clone(),
                cancellation: self.pipeline.cancellation().clone(),
            });
            self.pipeline.register_loader(
                hook.clone(),
                RegistrationKind::Plugin,
                Some(entry.plugin.clone()),
            );
            if entry.encode {
                self.pipeline.register_encoder(name.clone(), hook);
            }
        }
        for name in &self.transformer_order {
            let Some(entry) = self.wasm_transformers.get(name) else {
                continue;
            };
            self.pipeline.register_transformer(
                Arc::new(WasmTransformer {
                    name: name.clone(),
                    module: entry.module.clone(),
                    cancellation: self.pipeline.cancellation().clone(),
                }),
                RegistrationKind::Plugin,
                Some(entry.meta.plugin.clone()),
            );
        }
    }

    fn register_finalizers(&mut self) {
        let cancellation = self.pipeline.cancellation().clone();
        for (name, entry) in &self.finalizers {
            let finalizer: Arc<dyn Finalizer> = match &entry.hook {
                FinalizerHook::Wasm(module) => Arc::new(WasmFinalizer {
                    name: name.clone(),
                    module: module.clone(),
                    cancellation: cancellation.clone(),
                }),
                #[cfg(any(feature = "native-quickjs", feature = "wasm"))]
                FinalizerHook::Script { source, path } => Arc::new(JsFinalizer {
                    name: name.clone(),
                    source: source.clone(),
                    path: path.clone(),
                    cancellation: cancellation.clone(),
                }),
                #[cfg(not(any(feature = "native-quickjs", feature = "wasm")))]
                FinalizerHook::Script {} => Arc::new(UnavailableHook(name.clone())),
            };
            self.pipeline.register_finalizer(
                finalizer,
                entry.revision.clone(),
                Some(entry.plugin.clone()),
                entry.files.clone(),
            );
        }
    }

    fn register_language_loaders(&mut self) {
        for entry in &self.language_loaders {
            self.pipeline.register_loader(
                Arc::new(LanguageLoader {
                    name: entry.name.clone(),
                    language: Arc::clone(&entry.language),
                    format: entry.format.clone(),
                    cancellation: self.pipeline.cancellation().clone(),
                }),
                RegistrationKind::Plugin,
                Some(entry.plugin.clone()),
            );
        }
    }

    /// The manifest fields a build reads, so themes, UI, descriptions and
    /// version bumps keep the build cache.
    fn push_metadata(&mut self, plugin: &DiscoveredExtension) {
        let manifest = &plugin.manifest;
        let contributes = &manifest.contributes;
        self.cache_metadata.push(
            serde_json::json!({
                "id": manifest.id,
                "projectGlobal": manifest.project_global,
                "languages": contributes.languages,
                "loaders": contributes.loaders,
                "transformers": contributes.transformers,
                "finalizers": contributes.finalizers,
                "rules": contributes.rules,
            })
            .to_string(),
        );
    }

    /// What each extension transformer accepts and reads, for the pipeline.
    fn transformer_bindings(&self) -> Vec<salp_pipeline::TransformerBinding> {
        self.transformer_order
            .iter()
            .filter_map(|name| {
                let meta = match self.js_transformers.get(name) {
                    Some(script) => &script.meta,
                    None => &self.wasm_transformers.get(name)?.meta,
                };
                Some(salp_pipeline::TransformerBinding {
                    name: name.clone(),
                    formats: meta.formats.clone(),
                    schemas: meta.schemas.clone(),
                    checks: meta.checks.clone(),
                    contains: meta.contains.clone(),
                    reads: meta.reads.clone(),
                })
            })
            .collect()
    }

    #[cfg(any(feature = "native-quickjs", feature = "wasm"))]
    fn register_js_hooks(&mut self) {
        self.pipeline = self
            .pipeline
            .clone()
            .set_transformer_bindings(self.transformer_bindings());
        self.register_language_loaders();
        self.register_wasm_hooks();
        self.register_finalizers();
        let host = Arc::new(JsHookHost {
            cancellation: self.pipeline.cancellation().clone(),
        });
        for loader in self.js_loaders.values() {
            let hook = Arc::new(JsLoader {
                host: host.clone(),
                script: loader.clone(),
            });
            self.pipeline.register_loader(
                hook.clone(),
                RegistrationKind::Plugin,
                Some(loader.plugin.clone()),
            );
            if loader.exports.contains("encode") {
                self.pipeline.register_encoder(loader.name.clone(), hook);
            }
        }
        for name in &self.transformer_order {
            if let Some(script) = self.js_transformers.get(name) {
                self.pipeline.register_transformer(
                    Arc::new(JsTransformer {
                        host: host.clone(),
                        name: name.clone(),
                        script: script.clone(),
                    }),
                    RegistrationKind::Plugin,
                    Some(script.meta.plugin.clone()),
                );
            }
        }
    }

    #[cfg(not(any(feature = "native-quickjs", feature = "wasm")))]
    fn register_js_hooks(&mut self) {
        self.pipeline = self
            .pipeline
            .clone()
            .set_transformer_bindings(self.transformer_bindings());
        self.register_language_loaders();
        self.register_wasm_hooks();
        self.register_finalizers();
        for loader in self.js_loaders.values() {
            self.pipeline.register_loader(
                Arc::new(UnavailableHook(loader.name.clone())),
                RegistrationKind::Plugin,
                Some(loader.plugin.clone()),
            );
        }
        for name in &self.transformer_order {
            if let Some(script) = self.js_transformers.get(name) {
                self.pipeline.register_transformer(
                    Arc::new(UnavailableHook(name.clone())),
                    RegistrationKind::Plugin,
                    Some(script.meta.plugin.clone()),
                );
            }
        }
    }

    fn compute_cache_key(&self) -> String {
        let mut hasher = Sha256::new();
        let mut hooks = self
            .js_loaders
            .iter()
            .map(|(n, s)| (n, s.source.as_str()))
            .chain(
                self.js_transformers
                    .iter()
                    .map(|(n, s)| (n, s.source.as_str())),
            )
            .collect::<Vec<_>>();
        hooks.order_by(|a, b| a.0.cmp(b.0));
        for (name, source) in hooks {
            hasher.update(name.as_bytes());
            hasher.update(source.as_bytes());
        }
        for source in &self.cache_sources {
            hasher.update(source.as_bytes());
        }
        let mut metadata = self.cache_metadata.iter().collect::<Vec<_>>();
        metadata.order();
        for value in metadata {
            hasher.update(value.as_bytes());
        }
        digest_hex(hasher.finalize())
    }

    /// Whether any plugin contributes a lint rule.
    pub fn has_lint_rules(&self) -> bool {
        !self.rules.is_empty()
    }

    /// Whether any lint rule checks `file_path`; other files need not be read
    /// for plugin rules.
    pub fn checks(&self, file_path: &str) -> bool {
        self.rules.iter().any(|rule| rule.checks(file_path))
    }

    pub fn lint_cache_key(&self) -> String {
        let mut hasher = Sha256::new();
        hasher.update(self.pipeline.cache_key().as_bytes());
        for rule in &self.rules {
            hasher.update(rule.id.as_bytes());
            hasher.update(rule.path.as_str().as_bytes());
            hasher.update(rule.severity.as_bytes());
        }
        // The rules' file globs are part of the plugin manifests the
        // pipeline key hashes.
        digest_hex(hasher.finalize())
    }

    #[allow(clippy::result_large_err)]
    fn lint_rule(
        &self,
        rule: &LintRuleEntry,
        file_path: &str,
        source: &str,
    ) -> Result<Vec<PluginLintFinding>, PipelineError> {
        let cancellation = self.pipeline.cancellation();
        match &rule.hook {
            LintHook::Wasm(module) => {
                let found = match module.lint(&rule.name, file_path, source, Some(cancellation)) {
                    Ok(result) => result.map_err(PipelineError::other)?,
                    Err(ExtensionError::Cancelled) => return Err(PipelineError::Cancelled),
                    Err(error) => return Err(PipelineError::other(error.to_string())),
                };
                found
                    .into_iter()
                    .map(|finding| {
                        // A guest's byte range must fall on the text's characters.
                        if let Some(range) = &finding.range {
                            if range.start > range.end
                                || range.end > source.len()
                                || !source.is_char_boundary(range.start)
                                || !source.is_char_boundary(range.end)
                            {
                                return Err(PipelineError::other(format!(
                                    "returned range {}..{}, which is not a character range of the {}-byte text",
                                    range.start,
                                    range.end,
                                    source.len()
                                )));
                            }
                        }
                        Ok(PluginLintFinding {
                            rule_id: rule.id.clone(),
                            severity: rule.severity.clone(),
                            message: finding.message,
                            span: finding.range.map(|range| (range.start, range.end)),
                            replacement: finding.replacement,
                        })
                    })
                    .collect()
            }
            #[cfg(any(feature = "native-quickjs", feature = "wasm"))]
            LintHook::Script { source: script } => {
                let value = with_js_engine(cancellation, |engine| {
                    engine.call_value_without_context(
                        rule.path.as_str(),
                        script.as_str(),
                        "check",
                        &[
                            ScriptValue::Text(file_path.to_owned()),
                            ScriptValue::Text(source.to_owned()),
                        ],
                    )
                })
                .map_err(|error| script_to_build(cancellation, error))?;
                Ok(js_lint_findings(rule, value, source))
            }
            #[cfg(not(any(feature = "native-quickjs", feature = "wasm")))]
            LintHook::Script { .. } => Err(scripting_unavailable()),
            LintHook::Unavailable(error) => Err(PipelineError::other(error.clone())),
        }
    }

    #[allow(clippy::result_large_err)]
    pub fn lint(
        &self,
        file_path: &str,
        source: &str,
    ) -> Result<Vec<PluginLintFinding>, PipelineError> {
        let file_path = salp_fs::normalize_slashes(file_path);
        let mut findings = Vec::new();
        for rule in self.rules.iter().filter(|rule| rule.checks(&file_path)) {
            // One rule failing reports itself; the other rules' findings stay.
            match self.lint_rule(rule, &file_path, source) {
                Ok(found) => findings.extend(found),
                Err(PipelineError::Cancelled) => return Err(PipelineError::Cancelled),
                Err(error) => findings.push(PluginLintFinding {
                    rule_id: "std/plugin/error".into(),
                    severity: "error".into(),
                    message: format!("rule `{}`: {error}", rule.id),
                    span: None,
                    replacement: None,
                }),
            }
        }
        Ok(findings)
    }
}

fn compile_globs(field: &str, globs: &[String]) -> Result<Arc<globset::GlobSet>, PipelineError> {
    let mut set = globset::GlobSetBuilder::new();
    for glob in globs {
        set.add(globset::Glob::new(glob).map_err(|error| {
            PipelineError::other(format!("invalid `{field}` glob `{glob}`: {error}"))
        })?);
    }
    set.build()
        .map(Arc::new)
        .map_err(|error| PipelineError::other(error.to_string()))
}

async fn bundled_plugins() -> Result<(salp_fs::MemFs, Vec<DiscoveredExtension>), PipelineError> {
    let fs = salp_fs::MemFs::with_files(salp_bundled_extensions::files().iter().copied());
    let extensions = discover_build_extensions(&fs).await?;
    Ok((fs, extensions))
}

type PreparedGuestResult = Result<(ExtensionModule, Arc<String>), String>;

struct PreparedPlugin {
    plugin: DiscoveredExtension,
    js_loaders: Vec<HookSource>,
    js_transformers: Vec<HookSource>,
    js_finalizers: Vec<HookSource>,
    js_rules: Vec<Result<HookSource, String>>,
    sources: Vec<Arc<String>>,
}

struct PreparedPluginBatch {
    plugins: Vec<PreparedPlugin>,
    guests: HashMap<Utf8PathBuf, PreparedGuestResult>,
}

struct PreparedLintPlugin {
    js_rules: Vec<Result<HookSource, String>>,
    sources: Vec<Arc<String>>,
}

struct PreparedLintBatch {
    plugins: Vec<PreparedLintPlugin>,
    guests: HashMap<Utf8PathBuf, PreparedGuestResult>,
}

async fn prepare_bundled_plugins() -> Result<PreparedPluginBatch, PipelineError> {
    let (bundled_fs, bundled) = bundled_plugins().await?;
    prepare_plugins(&bundled_fs, &bundled, true).await
}

async fn prepare_bundled_lint(
) -> Result<(Vec<DiscoveredExtension>, PreparedLintBatch), PipelineError> {
    let (bundled_fs, bundled) = bundled_plugins().await?;
    let batch = prepare_lint_plugins(&bundled_fs, &bundled).await?;
    Ok((bundled, batch))
}

fn collect_guest_requests(
    plugins: &[DiscoveredExtension],
    bundled: bool,
    lint_only: bool,
) -> Vec<(Utf8PathBuf, String)> {
    let mut seen = BTreeSet::new();
    let mut requests = Vec::new();
    let mut push = |path: Utf8PathBuf, extension: &str| {
        if seen.insert(path.clone()) {
            requests.push((path, extension.to_owned()));
        }
    };
    for plugin in plugins {
        let extension = &plugin.manifest.id;
        if !lint_only {
            for entry in &plugin.manifest.contributes.loaders {
                if let Some(language) = &entry.language {
                    if !bundled {
                        if let Some(contribution) = plugin
                            .manifest
                            .contributes
                            .languages
                            .iter()
                            .find(|item| item.id == *language && item.path.is_some())
                        {
                            push(
                                resolve_plugin_path(
                                    &plugin.root,
                                    contribution
                                        .path
                                        .as_deref()
                                        .expect("validated language loader"),
                                ),
                                extension,
                            );
                        }
                    }
                    continue;
                }
                if let Some(hook) = entry.path.as_deref() {
                    let path = resolve_plugin_path(&plugin.root, hook);
                    if path.extension() == Some("wasm") {
                        push(path, extension);
                    }
                }
            }
            for entry in &plugin.manifest.contributes.transformers {
                let path = resolve_plugin_path(&plugin.root, &entry.path);
                if path.extension() == Some("wasm") {
                    push(path, extension);
                }
            }
            for entry in &plugin.manifest.contributes.finalizers {
                let path = resolve_plugin_path(&plugin.root, &entry.path);
                if path.extension() == Some("wasm") {
                    push(path, extension);
                }
            }
        }
        for entry in &plugin.manifest.contributes.rules {
            let path = resolve_plugin_path(&plugin.root, &entry.path);
            if path.extension() == Some("wasm") {
                push(path, extension);
            }
        }
    }
    requests
}

async fn load_guests_concurrent(
    fs: &dyn ProjectFs,
    requests: Vec<(Utf8PathBuf, String)>,
) -> HashMap<Utf8PathBuf, PreparedGuestResult> {
    let loaded = join_all(requests.into_iter().map(|(path, extension)| async move {
        let result = async {
            let bytes = fs
                .read(&path)
                .await
                .map_err(|error| format!("extension `{extension}`: {path}: {error}"))?;
            let digest = Arc::new(digest_hex(Sha256::digest(&bytes)));
            let module = ExtensionModule::load(&extension, &bytes, &CompiledModules::user())
                .await
                .map_err(|error| format!("extension `{extension}`: {path}: {error}"))?;
            Ok((module, digest))
        }
        .await;
        (path, result)
    }))
    .await;
    loaded.into_iter().collect()
}

async fn collect_plugin_sources(
    fs: &dyn ProjectFs,
    plugin: &DiscoveredExtension,
) -> Result<Vec<Arc<String>>, PipelineError> {
    // The app UI entry never runs in a build.
    let ui = plugin
        .manifest
        .contributes
        .ui
        .as_ref()
        .map(|ui| resolve_plugin_path(&plugin.root, &ui.path));
    let paths: Vec<_> = fs
        .walk_files(&plugin.root)
        .await?
        .into_iter()
        .filter(|path| is_javascript_hook(path) && ui.as_ref() != Some(path))
        .collect();
    try_join_all(paths.into_iter().map(|path| async move {
        // Cache identity only needs the bytes. Each hook decides
        // whether a decoding error disables the rule or the build.
        let bytes = read_bytes(fs, &path).await?;
        Ok(Arc::new(digest_hex(Sha256::digest(&bytes))))
    }))
    .await
}

async fn prepare_js_rules(
    fs: &dyn ProjectFs,
    plugin: &DiscoveredExtension,
) -> Vec<Result<HookSource, String>> {
    let entries: Vec<_> = plugin
        .manifest
        .contributes
        .rules
        .iter()
        .filter_map(|entry| {
            let path = resolve_plugin_path(&plugin.root, &entry.path);
            (path.extension() != Some("wasm")).then_some((entry.name.clone(), path))
        })
        .collect();
    join_all(entries.into_iter().map(|(name, path)| async move {
        prepare_hook(fs, &path, "check", &format!("plugin rule `{name}`"))
            .await
            .map_err(|error| error.to_string())
    }))
    .await
}

async fn prepare_plugins(
    fs: &dyn ProjectFs,
    plugins: &[DiscoveredExtension],
    bundled: bool,
) -> Result<PreparedPluginBatch, PipelineError> {
    let guest_requests = collect_guest_requests(plugins, bundled, false);
    let guests_fut = load_guests_concurrent(fs, guest_requests);
    let plugins_fut = try_join_all(plugins.iter().map(|plugin| async move {
        let loader_specs: Vec<_> = plugin
            .manifest
            .contributes
            .loaders
            .iter()
            .filter_map(|entry| {
                if entry.language.is_some() {
                    return None;
                }
                let hook = entry
                    .path
                    .as_deref()
                    .expect("manifest loaders have a path or language");
                let path = resolve_plugin_path(&plugin.root, hook);
                (path.extension() != Some("wasm")).then_some((entry.name.clone(), path))
            })
            .collect();
        let transformer_specs: Vec<_> = plugin
            .manifest
            .contributes
            .transformers
            .iter()
            .filter_map(|entry| {
                let path = resolve_plugin_path(&plugin.root, &entry.path);
                (path.extension() != Some("wasm")).then_some((entry.name.clone(), path))
            })
            .collect();
        let finalizer_specs: Vec<_> = plugin
            .manifest
            .contributes
            .finalizers
            .iter()
            .filter_map(|entry| {
                let path = resolve_plugin_path(&plugin.root, &entry.path);
                (path.extension() != Some("wasm")).then_some((entry.name.clone(), path))
            })
            .collect();

        let loaders_fut = try_join_all(loader_specs.into_iter().map(|(name, path)| async move {
            prepare_hook(fs, &path, "load", &format!("plugin loader `{name}`")).await
        }));
        let transformers_fut = try_join_all(transformer_specs.into_iter().map(
            |(name, path)| async move {
                prepare_hook(fs, &path, "apply", &format!("plugin transformer `{name}`")).await
            },
        ));
        let finalizers_fut =
            try_join_all(finalizer_specs.into_iter().map(|(name, path)| async move {
                prepare_hook(fs, &path, "finalize", &format!("plugin finalizer `{name}`")).await
            }));
        let rules_fut = prepare_js_rules(fs, plugin);
        let sources_fut = collect_plugin_sources(fs, plugin);

        let (js_loaders, js_transformers, js_finalizers, js_rules, sources) = join5(
            loaders_fut,
            transformers_fut,
            finalizers_fut,
            rules_fut,
            sources_fut,
        )
        .await;

        Ok::<PreparedPlugin, PipelineError>(PreparedPlugin {
            plugin: plugin.clone(),
            js_loaders: js_loaders?,
            js_transformers: js_transformers?,
            js_finalizers: js_finalizers?,
            js_rules,
            sources: sources?,
        })
    }));
    let (guests, prepared_plugins) = join(guests_fut, plugins_fut).await;
    Ok(PreparedPluginBatch {
        plugins: prepared_plugins?,
        guests,
    })
}

async fn prepare_lint_plugins(
    fs: &dyn ProjectFs,
    plugins: &[DiscoveredExtension],
) -> Result<PreparedLintBatch, PipelineError> {
    let guest_requests = collect_guest_requests(plugins, false, true);
    let guests_fut = load_guests_concurrent(fs, guest_requests);
    let plugins_fut = try_join_all(plugins.iter().map(|plugin| async move {
        let (js_rules, sources) = join(
            prepare_js_rules(fs, plugin),
            collect_plugin_sources(fs, plugin),
        )
        .await;
        Ok::<PreparedLintPlugin, PipelineError>(PreparedLintPlugin {
            js_rules,
            sources: sources?,
        })
    }));
    let (guests, prepared_plugins) = join(guests_fut, plugins_fut).await;
    Ok(PreparedLintBatch {
        plugins: prepared_plugins?,
        guests,
    })
}

#[derive(Clone)]
struct LanguageLoaderEntry {
    name: String,
    plugin: String,
    language: Arc<LanguageDefinition>,
    format: String,
}

/// Call-time state shared by the JavaScript hooks of one registration pass.
#[cfg(any(feature = "native-quickjs", feature = "wasm"))]
struct JsHookHost {
    cancellation: Arc<AtomicBool>,
}

#[cfg(any(feature = "native-quickjs", feature = "wasm"))]
struct JsLoader {
    host: Arc<JsHookHost>,
    script: JavaScriptLoader,
}

#[cfg(any(feature = "native-quickjs", feature = "wasm"))]
struct JsTransformer {
    host: Arc<JsHookHost>,
    name: String,
    script: JavaScriptTransformer,
}

#[cfg(any(feature = "native-quickjs", feature = "wasm"))]
impl Loader for JsLoader {
    fn id(&self) -> LoaderId {
        LoaderId::new(self.script.name.clone())
    }

    fn load(&self, cx: &mut LoadCx, input: &Source) -> Result<LoadOutput, PipelineError> {
        run_js_loader(
            &self.host,
            &self.script,
            &input.path,
            &input.bytes,
            cx.options(),
        )
    }
}

#[cfg(any(feature = "native-quickjs", feature = "wasm"))]
impl Transformer for JsTransformer {
    fn id(&self) -> TransformerId {
        TransformerId::new(self.name.clone())
    }

    #[allow(clippy::result_large_err)]
    fn resolve_arguments(&self, path: &str, arguments: &mut [String]) -> Result<(), PipelineError> {
        if !self.script.exports.contains("resolve") {
            return Ok(());
        }
        let cancellation = &self.host.cancellation;
        // One engine turn for all of a file's arguments.
        let resolved = with_js_engine(cancellation, |engine| {
            arguments
                .iter()
                .map(|argument| {
                    engine.call_value_without_context(
                        self.script.path.as_str(),
                        self.script.source.as_str(),
                        "resolve",
                        &[
                            ScriptValue::Text(path.to_owned()),
                            ScriptValue::Text(argument.clone()),
                        ],
                    )
                })
                .collect::<Result<Vec<_>, _>>()
        })
        .map_err(|error| script_to_build(cancellation, error))?;
        for (argument, value) in arguments.iter_mut().zip(resolved) {
            if let ScriptValue::Text(path) = value {
                *argument = path;
            }
        }
        Ok(())
    }

    fn transform(
        &self,
        cx: &mut TransformCx<'_>,
        content: ModuleContent,
    ) -> Result<ModuleContent, PipelineError> {
        run_js_transform(&self.host, &self.name, &self.script, content, cx)
    }
}

#[cfg(any(feature = "native-quickjs", feature = "wasm"))]
impl salp_pipeline::Encoder for JsLoader {
    #[allow(clippy::result_large_err)]
    fn encode(
        &self,
        cx: &EncodeCx,
        content: &ModuleContent,
    ) -> Result<Option<Vec<u8>>, PipelineError> {
        let cancellation = &self.host.cancellation;
        let mode = match cx.mode {
            salp_project_config::BuildMode::Debug => "debug",
            salp_project_config::BuildMode::Production => "production",
        };
        let result = with_js_engine(cancellation, |engine| {
            engine.call_optional_value_without_context(
                self.script.path.as_str(),
                self.script.source.as_str(),
                "encode",
                &[
                    ScriptValue::Text(cx.path.clone()),
                    content_to_script_value(content),
                    ScriptValue::Text(mode.into()),
                ],
            )
        })
        .map_err(|error| script_to_build(cancellation, error))?;
        Ok(Some(match result {
            Some(value) => script_value_to_content(value).raw_bytes().into_owned(),
            None => salp_pipeline::encode_content(content, cx.mode),
        }))
    }
}

/// Plugin hook registered when no JavaScript runtime is compiled in.
#[cfg(not(any(feature = "native-quickjs", feature = "wasm")))]
struct UnavailableHook(String);

#[cfg(not(any(feature = "native-quickjs", feature = "wasm")))]
impl Loader for UnavailableHook {
    fn id(&self) -> LoaderId {
        LoaderId::new(self.0.clone())
    }

    fn load(&self, _cx: &mut LoadCx, _input: &Source) -> Result<LoadOutput, PipelineError> {
        Err(scripting_unavailable())
    }
}

#[cfg(not(any(feature = "native-quickjs", feature = "wasm")))]
impl Transformer for UnavailableHook {
    fn id(&self) -> TransformerId {
        TransformerId::new(self.0.clone())
    }

    fn transform(
        &self,
        _cx: &mut TransformCx<'_>,
        _content: ModuleContent,
    ) -> Result<ModuleContent, PipelineError> {
        Err(scripting_unavailable())
    }
}

#[cfg(not(any(feature = "native-quickjs", feature = "wasm")))]
impl Finalizer for UnavailableHook {
    fn id(&self) -> String {
        self.0.clone()
    }

    fn finalize(
        &self,
        _cx: &mut salp_pipeline::FinalizeCx<'_>,
    ) -> Result<Vec<FinalizedFile>, PipelineError> {
        Err(scripting_unavailable())
    }
}

/// A finalizer written in JavaScript or TypeScript.
#[cfg(any(feature = "native-quickjs", feature = "wasm"))]
struct JsFinalizer {
    name: String,
    source: Arc<String>,
    path: Utf8PathBuf,
    cancellation: Arc<AtomicBool>,
}

#[cfg(any(feature = "native-quickjs", feature = "wasm"))]
impl Finalizer for JsFinalizer {
    fn id(&self) -> String {
        self.name.clone()
    }

    #[allow(clippy::result_large_err)]
    fn finalize(
        &self,
        cx: &mut salp_pipeline::FinalizeCx<'_>,
    ) -> Result<Vec<FinalizedFile>, PipelineError> {
        let pack = serde_json::json!({
            "id": cx.pack.id,
            "root": cx.pack.root,
            "files": cx.pack.files,
        });
        // Supply only the pack files admitted by this finalizer's filter.
        let invocation = InvocationContext {
            dependency: cx
                .pack
                .files
                .iter()
                .filter_map(|file| {
                    let content = cx.content(file)?;
                    let bytes = content.transformed_bytes();
                    let value = match content.kind() {
                        salp_pipeline::ContentKind::Bytes => ScriptValue::Bytes(bytes.into_owned()),
                        _ => ScriptValue::Text(String::from_utf8_lossy(&bytes).into_owned()),
                    };
                    Some((file.clone(), value))
                })
                .collect(),
            finalize: true,
            ..Default::default()
        };
        let options = serde_json::to_string(cx.options).expect("options are JSON");
        let (_, state) = with_js_engine(&self.cancellation, |engine| {
            engine.call_value(
                self.path.as_str(),
                self.source.as_str(),
                "finalize",
                &[
                    ScriptValue::Json(pack.to_string()),
                    ScriptValue::Json(options),
                ],
                &invocation,
            )
        })
        .map_err(|error| script_to_build(&self.cancellation, error))?;
        for path in &state.reads {
            cx.record_read(path);
        }
        Ok(state
            .virtual_files
            .into_iter()
            .map(|file| finalized_file(file.path, file.content))
            .collect())
    }
}

#[cfg(not(any(feature = "native-quickjs", feature = "wasm")))]
fn scripting_unavailable() -> PipelineError {
    PipelineError::other("JavaScript scripting is unavailable in this build")
}

#[cfg(any(feature = "native-quickjs", feature = "wasm"))]
fn script_to_build(cancellation: &AtomicBool, error: ScriptError) -> PipelineError {
    if cancellation.load(Ordering::Acquire) {
        PipelineError::Cancelled
    } else {
        PipelineError::Diagnostic(Box::new(error))
    }
}

#[cfg(any(feature = "native-quickjs", feature = "wasm"))]
fn with_js_engine<T>(
    cancellation: &Arc<AtomicBool>,
    callback: impl FnOnce(&mut JavaScriptHost) -> T,
) -> T {
    crate::javascript_runtime::with_plugin_host(|host| {
        #[cfg(feature = "native-quickjs")]
        host.set_cancellation_flag(Some(cancellation.clone()));
        #[cfg(not(feature = "native-quickjs"))]
        let _ = cancellation;
        callback(host)
    })
}

#[cfg(any(feature = "native-quickjs", feature = "wasm"))]
#[allow(clippy::result_large_err)]
fn run_js_loader(
    host: &JsHookHost,
    script: &JavaScriptLoader,
    path: &Utf8Path,
    bytes: &[u8],
    options: &std::collections::BTreeMap<String, Value>,
) -> Result<LoadOutput, PipelineError> {
    let cancellation = &host.cancellation;
    let script_path = salp_fs::normalize_slashes(path.as_str());
    let content_arg = if let Ok(text) = std::str::from_utf8(bytes) {
        ScriptValue::Text(text.to_owned())
    } else {
        ScriptValue::Bytes(bytes.to_vec())
    };
    let (value, context) = with_js_engine(cancellation, |engine| {
        engine.call_value(
            script.path.as_str(),
            script.source.as_str(),
            "load",
            &[
                ScriptValue::Text(script_path.clone()),
                content_arg,
                ScriptValue::Json(serde_json::to_string(options).expect("options are JSON")),
            ],
            &InvocationContext {
                allow_virtual_files: true,
                ..Default::default()
            },
        )
    })
    .map_err(|error| script_to_build(cancellation, error))?;
    let output_path = if script.exports.contains("outputPath") {
        let result = with_js_engine(cancellation, |engine| {
            engine.call_value_without_context(
                script.path.as_str(),
                script.source.as_str(),
                "outputPath",
                &[ScriptValue::Text(script_path.clone())],
            )
        })
        .map_err(|error| script_to_build(cancellation, error))?;
        match result {
            ScriptValue::Text(value) => Utf8PathBuf::from(value),
            _ => path.to_owned(),
        }
    } else {
        path.to_owned()
    };
    // Checked even for a passthrough, which applies none, so mistakes show.
    let transformers = parse_transformer_headers(path, &context.transformers)?;
    if context.passthrough {
        return Ok(LoadOutput {
            content: ModuleContent::bytes(bytes.to_vec()),
            transformers: vec![],
            output_path,
            passthrough: true,
            omit: context.omit_file,
            children: vec![],
            virtual_files: to_virtual_file_inputs(context.virtual_files),
            format: Some(script.format.clone()),
            generator_profile: None,
        });
    }
    Ok(LoadOutput {
        content: script_value_to_content(value),
        transformers,
        output_path,
        passthrough: false,
        omit: context.omit_file,
        children: vec![],
        virtual_files: to_virtual_file_inputs(context.virtual_files),
        format: Some(script.format.clone()),
        generator_profile: None,
    })
}

#[cfg(any(feature = "native-quickjs", feature = "wasm"))]
#[allow(clippy::result_large_err)]
fn run_js_transform(
    host: &JsHookHost,
    name: &str,
    script: &JavaScriptTransformer,
    content: ModuleContent,
    cx: &mut TransformCx<'_>,
) -> Result<ModuleContent, PipelineError> {
    let cancellation = &host.cancellation;
    let file_path = salp_fs::normalize_slashes(cx.file_path);
    let invocation = InvocationContext {
        dependency: cx
            .args
            .iter()
            .filter_map(|arg| {
                cx.get_dependency(arg)
                    .map(|value| (arg.clone(), content_to_script_value(&value)))
            })
            .collect(),
        ..Default::default()
    };
    let option_value = Value::Object(
        cx.options
            .iter()
            .map(|(k, v)| (k.clone(), v.clone()))
            .collect(),
    );
    let dependencies = Value::Array(cx.args.iter().cloned().map(Value::String).collect());
    let args_value = cx
        .argument_values
        .map(|values| Value::Array(values.to_vec()));
    let mut args = vec![
        ScriptValue::Text(file_path),
        content_to_script_value(&content),
        ScriptValue::Json(args_value.as_ref().unwrap_or(&dependencies).to_string()),
        ScriptValue::Json(option_value.to_string()),
    ];
    if args_value.is_some() {
        args.push(ScriptValue::Json(dependencies.to_string()));
    }
    let (value, invocation) = with_js_engine(cancellation, |engine| {
        engine.call_value(
            script.path.as_str(),
            script.source.as_str(),
            "apply",
            &args,
            &invocation,
        )
    })
    .map_err(|error| script_to_build(cancellation, error))?;
    for dependency in invocation.omit_dependencies {
        cx.omit_resolved_dependency(name, &dependency)?;
    }
    if invocation.omit_file {
        cx.omit_file();
    }
    match value {
        ScriptValue::Json(text) if text == "null" => Ok(content),
        value => Ok(script_value_to_content(value)),
    }
}

#[cfg(any(feature = "native-quickjs", feature = "wasm"))]
fn to_virtual_file_inputs(files: Vec<VirtualFile>) -> Vec<VirtualFileInput> {
    virtual_file_inputs(files.into_iter().map(|file| (file.path, file.content)))
}

/// Files a JavaScript or Wasm hook created, as build inputs.
pub(crate) fn virtual_file_inputs(
    files: impl IntoIterator<Item = (String, Vec<u8>)>,
) -> Vec<salp_pipeline::VirtualFileInput> {
    files
        .into_iter()
        .map(|(path, bytes)| salp_pipeline::VirtualFileInput {
            path: Utf8PathBuf::from(path),
            bytes,
        })
        .collect()
}

async fn read_bytes(fs: &dyn ProjectFs, path: &Utf8Path) -> Result<Vec<u8>, PipelineError> {
    Ok(fs.read(path).await?)
}

async fn read_script(fs: &dyn ProjectFs, path: &Utf8Path) -> Result<String, PipelineError> {
    let bytes = read_bytes(fs, path).await?;
    String::from_utf8(bytes).map_err(|error| {
        PipelineError::Fs(FsError::InvalidUtf8 {
            path: path.to_owned(),
            source: error.utf8_error(),
        })
    })
}

fn is_javascript_hook(path: &Utf8Path) -> bool {
    matches!(path.extension(), Some("js" | "mjs" | "ts" | "mts"))
}

/// A bundled, transpiled hook module and the names it exports.
struct HookSource {
    source: Arc<String>,
    #[cfg(any(feature = "native-quickjs", feature = "wasm"))]
    exports: Arc<BTreeSet<String>>,
}

/// Bundle, transpile and analyze a plugin hook, requiring it to export `hook`.
async fn prepare_hook(
    fs: &dyn ProjectFs,
    path: &Utf8Path,
    hook: &str,
    context: &str,
) -> Result<HookSource, PipelineError> {
    let source = read_script(fs, path).await?;
    let prepared =
        salp_bundler::bundle_script(fs, path, &source, salp_bundler::RestrictedScriptPolicy)
            .await
            .map_err(script_bundle_error)?;
    let source = prepared.source;
    let exports = prepared.exports;
    if !exports.contains(hook) {
        return Err(PipelineError::other(format!(
            "{context} must export `{hook}(...)`"
        )));
    }
    Ok(HookSource {
        source: Arc::new(source),
        #[cfg(any(feature = "native-quickjs", feature = "wasm"))]
        exports: Arc::new(exports),
    })
}

/// Compile a generator through the same restricted graph as plugin hooks.
pub(crate) async fn prepare_generator_source(
    fs: &dyn ProjectFs,
    path: &Utf8Path,
    source: &str,
    program: Option<&salp_bundler::RestrictedScriptProgram>,
) -> Result<PreparedScript, PipelineError> {
    let prepared = salp_bundler::bundle_script_with_program(
        fs,
        path,
        source,
        salp_bundler::RestrictedScriptPolicy,
        program,
    )
    .await
    .map_err(script_bundle_error)?;
    Ok(PreparedScript {
        source: prepared.source,
        dependencies: prepared.dependencies,
        absent: prepared.absent,
    })
}

fn script_bundle_error(error: salp_bundler::BundleError) -> PipelineError {
    match error {
        salp_bundler::BundleError::Fs(error) => PipelineError::Fs(error),
        salp_bundler::BundleError::ScriptImport {
            path,
            source_text,
            specifier,
            line,
            reason,
        } => PipelineError::Diagnostic(Box::new(ScriptError::from_javascript(
            path.as_str(),
            &source_text,
            format!("cannot import `{specifier}`: {reason}\n{path}:{line}:1"),
        ))),
        error => PipelineError::other(error.to_string()),
    }
}

/// A file a plugin finalizer wrote: a `.json` file holding JSON is written as
/// JSON content, so the compile mode formats it like other JSON outputs.
pub(crate) fn finalized_file(path: String, bytes: Vec<u8>) -> FinalizedFile {
    let json = path
        .ends_with(".json")
        .then(|| std::str::from_utf8(&bytes).ok())
        .flatten()
        .and_then(|text| salp_json::JsonDocument::parse_strict(text, None).ok());
    let content = match json {
        Some(document) => ModuleContent::document(document, false),
        None => ModuleContent::bytes(bytes),
    };
    FinalizedFile { path, content }
}

pub(crate) fn parse_transformer_headers(
    path: &Utf8Path,
    headers: &[String],
) -> Result<Vec<AppliedTransformer>, PipelineError> {
    if headers.is_empty() {
        return Ok(Vec::new());
    }
    let joined = headers.join(" ");
    Ok(parse_transformer_statements(&joined)
        .map_err(|error| {
            PipelineError::Diagnostic(Box::new(error.into_diagnostic(path.as_str(), &joined)))
        })?
        .iter()
        .map(AppliedTransformer::from_statement)
        .collect())
}

#[cfg(any(feature = "native-quickjs", feature = "wasm"))]
fn content_to_script_value(content: &ModuleContent) -> ScriptValue {
    match content {
        // Scripts read documents through arena views; an edited value
        // crosses as JSON text (a recorded boundary).
        ModuleContent::Edited(value) => {
            ScriptValue::Json(value.to_json_string(salp_json::JsonWriteOptions::default()))
        }
        // Read lazily from the arena; unwritten parts come back verbatim.
        ModuleContent::Source { text, .. } => {
            ScriptValue::Document(Arc::new(salp_json::JsonDocument::parse(text.clone())))
        }
        ModuleContent::Document { document, .. } => ScriptValue::Document(document.clone()),
        ModuleContent::Lang(value) => ScriptValue::Text(value.to_text().into_owned()),
        ModuleContent::JavaScript(value) => ScriptValue::Text(
            std::str::from_utf8(value)
                .expect("JavaScript content is valid UTF-8")
                .to_owned(),
        ),
        ModuleContent::Bytes(value) => ScriptValue::Bytes(value.to_vec()),
    }
}

#[cfg(any(feature = "native-quickjs", feature = "wasm"))]
fn script_value_to_content(value: ScriptValue) -> ModuleContent {
    match value {
        ScriptValue::Text(text) => {
            // JSON text a script returns stays an unwritten document.
            let document = salp_json::JsonDocument::parse(text.as_str());
            if document.is_strict() && document.root().is_some() {
                ModuleContent::document(document, false)
            } else {
                ModuleContent::lang(text)
            }
        }
        // A result stays an unwritten document, encoded from the arena.
        ScriptValue::Json(text) => {
            let document = salp_json::JsonDocument::parse(text.as_str());
            if document.is_strict() {
                ModuleContent::document(document, false)
            } else {
                ModuleContent::lang(text)
            }
        }
        ScriptValue::Document(document) => ModuleContent::Document {
            document,
            passthrough: false,
        },
        ScriptValue::Bytes(bytes) => ModuleContent::bytes(bytes),
    }
}

#[cfg(any(feature = "native-quickjs", feature = "wasm"))]
fn js_lint_findings(
    rule: &LintRuleEntry,
    value: ScriptValue,
    source: &str,
) -> Vec<PluginLintFinding> {
    let message = |message: String| PluginLintFinding {
        rule_id: rule.id.clone(),
        severity: rule.severity.clone(),
        message,
        span: None,
        replacement: None,
    };
    let text = match value {
        ScriptValue::Text(text) if text.is_empty() => return Vec::new(),
        ScriptValue::Text(text) => return vec![message(text)],
        ScriptValue::Json(text) => text,
        ScriptValue::Document(document) => ScriptValue::document_text(&document),
        ScriptValue::Bytes(_) => return Vec::new(),
    };
    let document = salp_json::JsonDocument::parse(text.as_str());
    let Some(root) = document.root() else {
        return Vec::new();
    };
    let offsets = std::cell::OnceCell::new();
    let finding = |node: salp_json::JsonNode<'_>| -> Option<PluginLintFinding> {
        if let Some(text) = node.as_str() {
            return (!text.is_empty()).then(|| message(text.to_owned()));
        }
        let span = node
            .get("start")
            .and_then(salp_json::JsonNode::as_u64)
            .zip(node.get("end").and_then(salp_json::JsonNode::as_u64))
            .and_then(|(start, end)| {
                // Rules return JavaScript string offsets.
                let offsets = offsets.get_or_init(|| salp_script::Utf16Offsets::new(source));
                let byte = |offset| offsets.byte(offset as usize);
                Some((byte(start)?, byte(end)?)).filter(|(start, end)| start <= end)
            });
        Some(PluginLintFinding {
            span,
            replacement: node
                .get("replacement")
                .and_then(salp_json::JsonNode::as_str)
                .map(ToOwned::to_owned),
            ..message(node.get("message")?.as_str()?.to_owned())
        })
    };
    match root.as_array() {
        Some(items) => items.iter().filter_map(finding).collect(),
        None => finding(root).into_iter().collect(),
    }
}

#[cfg(all(test, feature = "native-quickjs"))]
mod tests {
    use super::*;
    use salp_pipeline::TransformSession;
    use std::collections::BTreeMap;

    #[tokio::test]
    async fn loaded_documents_reach_scripts_like_their_values() {
        let fs = salp_fs::MemFs::with_files([
            (
                "salp/extensions/echo/manifest.json",
                br#"{"id":"echo","name":"echo","version":"1.0.0","contributes":{"transformers":[{"name":"echo","path":"./transformer.js","formats":["json"]}]}}"#.as_slice(),
            ),
            (
                "salp/extensions/echo/transformer.js",
                br#"export function apply(path, value) {
                    return {value, keys: Object.keys(value), type: typeof value.n};
                }"#
                .as_slice(),
            ),
        ]);
        let registry = PluginRegistry::load(&fs).await.unwrap();
        let source = r#"{
            // a comment
            "s": "esc\"aped é", "n": 1.50, "big": 18446744073709551615,
            "list": [1, {"deep": [true, null]}], "2": "integer-like key"
        }"#;
        let document = salp_json::JsonDocument::parse_strict(source, None).unwrap();
        let value = document.root_value().unwrap();
        let run = |content| {
            let (args, options) = (Vec::new(), BTreeMap::new());
            let mut session = TransformSession::default();
            let mut cx = TransformCx::new("BP/a.json", &args, &options, &mut session);
            registry
                .pipeline
                .transform("echo", content, &mut cx)
                .unwrap()
                .to_json()
        };
        let from_document = run(ModuleContent::document(document, false));
        assert_eq!(from_document, run(ModuleContent::json(value)));
        let value = &from_document.unwrap()["value"];
        assert_eq!(value["s"], "esc\"aped é");
        // JS numbers: integers stay integers, `u64::MAX` rounds to a double.
        assert_eq!(value["list"][0], serde_json::json!(1));
        assert_eq!(value["big"].as_f64(), Some(18446744073709551615_u64 as f64));
    }

    #[tokio::test]
    async fn plugin_hooks_receive_portable_paths() {
        let fs = salp_fs::MemFs::with_files([
            (
                "salp/extensions/paths/manifest.json",
                br#"{
                  "id": "paths",
                  "name": "paths",
                  "version": "1.0.0",
                  "contributes": {
                    "loaders": [
                      {
                        "name": "paths",
                        "path": "./loader.js"
                      }
                    ],
                    "transformers": [
                      {
                        "name": "paths",
                        "path": "./transformer.js",
                        "formats": ["json"]
                      }
                    ],
                    "rules": [
                      {
                        "name": "paths",
                        "path": "./rule.js"
                      }
                    ]
                  }
                }"#
                .as_slice(),
            ),
            (
                "salp/extensions/paths/loader.js",
                br#"import { passthrough } from '@salp/build'; export function load(path, raw) {
                    if (path !== 'BP/entities/foo.json') throw new Error(path);
                    passthrough();
                    return raw;
                }
                export function outputPath(path) {
                    if (path !== 'BP/entities/foo.json') throw new Error(path);
                    return path.replace('foo.json', 'bar.json');
                }"#
                .as_slice(),
            ),
            (
                "salp/extensions/paths/transformer.js",
                br#"export function resolve(path, arg) {
                    if (path !== 'BP/entities/foo.json') throw new Error(path);
                    if (arg !== 'BP/entities/base.json') throw new Error(arg);
                    return './renamed.json';
                }
                export function apply(path, value, args) {
                    if (path !== 'BP/entities/foo.json') throw new Error(path);
                    return {path, args};
                }"#
                .as_slice(),
            ),
            (
                "salp/extensions/paths/rule.js",
                br#"export function check(path) {
                    if (path !== 'BP/entities/foo.json') throw new Error(path);
                    return [{message: path}];
                }"#
                .as_slice(),
            ),
        ]);
        let registry = PluginRegistry::load(&fs).await.unwrap();
        let host = JsHookHost {
            cancellation: Arc::new(AtomicBool::new(false)),
        };
        // Exercise Windows separators even on Unix test runners.
        let path = r"BP\entities\foo.json";
        let bytes = b"{\r\n  \"preserved\": true\r\n}";
        let loaded = run_js_loader(
            &host,
            &registry.js_loaders["paths"],
            Utf8Path::new(path),
            bytes,
            &Default::default(),
        )
        .unwrap();
        assert!(loaded.passthrough);
        assert_eq!(loaded.content.raw_bytes().as_ref(), bytes);
        assert_eq!(loaded.output_path, Utf8Path::new("BP/entities/bar.json"));

        let mut transformer = salp_pipeline::AppliedTransformer {
            name: "paths".into(),
            arguments: vec!["./base.json".into()],
            argument_values: None,
            options: BTreeMap::new(),
        };
        registry
            .pipeline
            .resolve_arguments(Utf8Path::new(path), &mut transformer)
            .unwrap();
        let mut session = TransformSession::default();
        let mut cx = TransformCx::new(
            path,
            &transformer.arguments,
            &transformer.options,
            &mut session,
        );
        let transformed = registry
            .pipeline
            .transform("paths", ModuleContent::json(Value::Null), &mut cx)
            .unwrap();
        assert_eq!(
            transformed.to_json(),
            Some(serde_json::json!({
                "path": "BP/entities/foo.json", "args": ["BP/entities/renamed.json"]
            }))
        );
        let findings = registry.lint(path, "{}").unwrap();
        assert_eq!(findings.len(), 1);
        assert_eq!(findings[0].message, "BP/entities/foo.json");
    }

    #[tokio::test]
    async fn invalid_utf8_in_a_lint_rule_does_not_abort_builds() {
        let fs = salp_fs::MemFs::with_files([
            ("salp/extensions/notes/manifest.json",
              br#"{"id":"notes","name":"notes","version":"1.0.0","contributes":{"rules":[{"name":"broken","path":"rule.js"}]}}"#.as_slice()),
            ("salp/extensions/notes/rule.js", &[0xff]),
        ]);
        let build = PluginRegistry::load(&fs).await.unwrap();
        let lint = PluginRegistry::load_lint(&fs).await.unwrap();
        for registry in [build, lint] {
            let findings = registry.lint("BP/a.json", "{}").unwrap();
            assert!(
                findings
                    .iter()
                    .any(|finding| finding.rule_id == "std/plugin/error"
                        && finding.message.contains("rule.js")),
                "{findings:?}"
            );
        }
    }

    #[tokio::test]
    async fn invalid_utf8_in_a_build_hook_still_rejects_the_plugin() {
        let fs = salp_fs::MemFs::with_files([
            ("salp/extensions/notes/manifest.json",
              br#"{"id":"notes","name":"notes","version":"1.0.0","contributes":{"loaders":[{"name":"broken","path":"loader.js"}]}}"#.as_slice()),
            ("salp/extensions/notes/loader.js", &[0xff]),
        ]);
        assert!(matches!(
            PluginRegistry::load(&fs).await,
            Err(PipelineError::Fs(FsError::InvalidUtf8 { .. }))
        ));
    }

    /// A rule with `files` is not called for other files, so they need not
    /// be read for it.
    #[tokio::test]
    async fn rules_check_only_the_files_they_declare() {
        let fs = salp_fs::MemFs::with_files([
            (
                "salp/extensions/notes/manifest.json",
                br#"{"id":"notes","name":"notes","version":"1.0.0","contributes":{"rules":[{"name":"notes","path":"./rule.js","files":["**/*.txt"]}]}}"#
                    .as_slice(),
            ),
            (
                "salp/extensions/notes/rule.js",
                br#"export function check(path) {
                    if (!path.endsWith('.txt')) throw new Error(path);
                    return [{message: path}];
                }"#
                .as_slice(),
            ),
        ]);
        let registry = PluginRegistry::load_lint(&fs).await.unwrap();
        assert!(registry.checks("BP/notes/a.txt"));
        assert!(!registry.checks("BP/entities/a.json"));
        assert!(registry
            .lint("BP/entities/a.json", "{}")
            .unwrap()
            .is_empty());
        let findings = registry.lint(r"BP\notes\a.txt", "").unwrap();
        assert_eq!(findings.len(), 1);
        assert_eq!(findings[0].message, "BP/notes/a.txt");
    }

    #[tokio::test]
    async fn concurrent_plugin_load_preserves_later_extension_override_order() {
        let fs = salp_fs::MemFs::with_files([
            (
                "salp/extensions/01-first/manifest.json",
                br#"{"id":"01-first","name":"first","version":"1.0.0","contributes":{"loaders":[{"name":"shared","path":"./loader.js"}],"transformers":[{"name":"shared-tx","path":"./tx.js","formats":["json"]}]}}"#
                    .as_slice(),
            ),
            (
                "salp/extensions/01-first/loader.js",
                br#"export function load() { return "first"; }"#.as_slice(),
            ),
            (
                "salp/extensions/01-first/tx.js",
                br#"export function apply() { return { winner: "first" }; }"#.as_slice(),
            ),
            (
                "salp/extensions/02-second/manifest.json",
                br#"{"id":"02-second","name":"second","version":"1.0.0","contributes":{"loaders":[{"name":"shared","path":"./loader.js"}],"transformers":[{"name":"shared-tx","path":"./tx.js","formats":["json"]}]}}"#
                    .as_slice(),
            ),
            (
                "salp/extensions/02-second/loader.js",
                br#"export function load() { return "second"; }"#.as_slice(),
            ),
            (
                "salp/extensions/02-second/tx.js",
                br#"export function apply() { return { winner: "second" }; }"#.as_slice(),
            ),
        ]);
        let via_load = PluginRegistry::load(&fs).await.unwrap();
        let discovered = discover_build_extensions(&fs).await.unwrap();
        let via_from_plugins = PluginRegistry::from_plugins(&fs, &discovered)
            .await
            .unwrap();

        assert_eq!(
            via_load.pipeline().cache_key(),
            via_from_plugins.pipeline().cache_key()
        );
        assert_eq!(via_load.js_loaders["shared"].plugin, "02-second");
        assert_eq!(
            via_load.js_transformers["shared-tx"].meta.plugin,
            "02-second"
        );

        let (args, options) = (Vec::new(), BTreeMap::new());
        let mut session = TransformSession::default();
        let mut cx = TransformCx::new("BP/a.json", &args, &options, &mut session);
        let transformed = via_load
            .pipeline
            .transform("shared-tx", ModuleContent::json(Value::Null), &mut cx)
            .unwrap();
        assert_eq!(
            transformed.to_json(),
            Some(serde_json::json!({ "winner": "second" }))
        );
    }
}
