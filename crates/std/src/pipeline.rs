//! [`BuiltinPipeline`]: built-in and project plugin registrations plus the
//! generator script preparation cache.

use camino::{Utf8Path, Utf8PathBuf};
use salp_fs::ProjectFs;
use salp_pipeline::{
    BuildPipeline, FingerprintLookup, PipelineError, PrepareContext, PreparedLoad,
};
use salp_project_config::builtins::LoadPreparation;
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, HashMap};
use std::future::Future;
use std::pin::Pin;
use std::sync::{
    atomic::{AtomicBool, AtomicUsize, Ordering},
    Arc, Mutex,
};
#[cfg(not(target_arch = "wasm32"))]
use tokio::sync::OnceCell;

use crate::plugins::PluginRegistry;

#[derive(Clone)]
pub struct BuiltinPipeline {
    pub plugins: PluginRegistry,
    /// One preparation per generator and pipeline: a new source of the same
    /// path replaces the last, so the cache follows the generators in the
    /// project rather than every revision ever edited.
    script_cache: Arc<Mutex<HashMap<String, CachedScriptPreparation>>>,
    #[cfg(not(target_arch = "wasm32"))]
    script_inflight: Arc<Mutex<HashMap<String, Arc<OnceCell<PreparedLoad>>>>>,
    script_cache_hits: Arc<AtomicUsize>,
    script_cache_misses: Arc<AtomicUsize>,
}

#[derive(Clone)]
struct CachedScriptPreparation {
    key: String,
    bytes: Vec<u8>,
    imports: BTreeMap<Utf8PathBuf, String>,
}

impl Default for BuiltinPipeline {
    fn default() -> Self {
        Self::new()
    }
}

impl BuiltinPipeline {
    pub fn with_cancellation(mut self, flag: Arc<AtomicBool>) -> Self {
        self.plugins = self.plugins.with_cancellation(flag);
        self
    }

    pub fn new() -> Self {
        Self {
            plugins: PluginRegistry::default(),
            script_cache: Arc::new(Mutex::new(HashMap::new())),
            #[cfg(not(target_arch = "wasm32"))]
            script_inflight: Arc::new(Mutex::new(HashMap::new())),
            script_cache_hits: Arc::new(AtomicUsize::new(0)),
            script_cache_misses: Arc::new(AtomicUsize::new(0)),
        }
    }

    pub fn with_plugins(plugins: PluginRegistry) -> Self {
        Self {
            plugins,
            script_cache: Arc::new(Mutex::new(HashMap::new())),
            #[cfg(not(target_arch = "wasm32"))]
            script_inflight: Arc::new(Mutex::new(HashMap::new())),
            script_cache_hits: Arc::new(AtomicUsize::new(0)),
            script_cache_misses: Arc::new(AtomicUsize::new(0)),
        }
    }

    async fn prepare_script(
        &self,
        fs: &dyn ProjectFs,
        path: &Utf8Path,
        source: &str,
        key: &str,
        fingerprints: &dyn FingerprintLookup,
        program: Option<&salp_bundler::RestrictedScriptProgram>,
    ) -> Result<PreparedLoad, PipelineError> {
        self.script_cache_misses.fetch_add(1, Ordering::Relaxed);
        let prepared = crate::plugins::prepare_generator_source(fs, path, source, program).await?;
        let mut imports = BTreeMap::new();
        for dependency in prepared.dependencies {
            let fingerprint = dependency_fingerprint(fs, &dependency, fingerprints).await?;
            imports.insert(dependency, fingerprint);
        }
        let bytes = prepared.source.into_bytes();
        let result = PreparedLoad {
            bytes: Some(bytes.clone()),
            imports: imports.keys().cloned().collect(),
            ..Default::default()
        };
        self.script_cache
            .lock()
            .expect("script cache poisoned")
            .insert(
                script_cache_slot(path, self.plugins.pipeline().cache_key()),
                CachedScriptPreparation {
                    key: key.to_owned(),
                    bytes,
                    imports,
                },
            );
        Ok(result)
    }
}

impl BuildPipeline for BuiltinPipeline {
    fn encode_builtin(
        &self,
        packs: &std::collections::BTreeMap<String, String>,
        path: &Utf8Path,
        content: &salp_pipeline::ModuleContent,
        mode: salp_project_config::BuildMode,
    ) -> salp_fs::SharedSource {
        crate::embedded::encode(packs, path.as_str(), content, mode)
            .map(|bytes| salp_fs::SharedSource::Binary(bytes.into()))
            .unwrap_or_else(|| salp_pipeline::encode_content_shared(content, mode))
    }

    fn registry(&self) -> &salp_pipeline::PluginRegistry {
        self.plugins.pipeline()
    }

    fn script_cache_profile(&self) -> (usize, usize) {
        (
            self.script_cache_hits.load(Ordering::Relaxed),
            self.script_cache_misses.load(Ordering::Relaxed),
        )
    }

    fn prepare_load<'a>(
        &'a self,
        fs: &'a dyn ProjectFs,
        loader: &'a str,
        path: &'a Utf8Path,
        bytes: &'a [u8],
        ctx: &'a PrepareContext<'a>,
    ) -> Pin<Box<dyn Future<Output = Result<PreparedLoad, PipelineError>> + 'a>> {
        let preparation = self
            .plugins
            .pipeline()
            .builtin_loader(loader)
            .map(|builtin| builtin.capabilities().preparation)
            .unwrap_or(LoadPreparation::None);
        if preparation == LoadPreparation::Script {
            return Box::pin(crate::script_bundle::prepare(fs, path, bytes, ctx));
        }
        let fingerprints = ctx.fingerprints;
        let program = ctx
            .compiler
            .and_then(|compiler| compiler.restricted_program());
        if preparation == LoadPreparation::Generator
            && matches!(path.extension(), Some("js" | "mjs" | "ts" | "mts"))
        {
            return Box::pin(async move {
                let source = std::str::from_utf8(bytes)
                    .map_err(|error| PipelineError::Other(error.to_string()))?;
                let key = script_cache_key(path, source, self.plugins.pipeline().cache_key());
                let cached = self
                    .script_cache
                    .lock()
                    .expect("script cache poisoned")
                    .get(&script_cache_slot(
                        path,
                        self.plugins.pipeline().cache_key(),
                    ))
                    .filter(|cached| cached.key == key)
                    .cloned();
                if let Some(cached) = cached {
                    let mut valid = true;
                    for (dependency, fingerprint) in &cached.imports {
                        // One that is gone may no longer be imported, or is
                        // reported where it is missed.
                        let current = dependency_fingerprint(fs, dependency, fingerprints).await;
                        if current.ok().as_ref() != Some(fingerprint) {
                            valid = false;
                            break;
                        }
                    }
                    if valid {
                        self.script_cache_hits.fetch_add(1, Ordering::Relaxed);
                        return Ok(PreparedLoad {
                            bytes: Some(cached.bytes),
                            imports: cached.imports.keys().cloned().collect(),
                            ..Default::default()
                        });
                    }
                }
                #[cfg(not(target_arch = "wasm32"))]
                {
                    let cell = self
                        .script_inflight
                        .lock()
                        .expect("script in-flight cache poisoned")
                        .entry(key.clone())
                        .or_insert_with(|| Arc::new(OnceCell::new()))
                        .clone();
                    let result = cell
                        .get_or_try_init(|| {
                            self.prepare_script(fs, path, source, &key, fingerprints, program)
                        })
                        .await
                        .cloned();
                    let mut inflight = self
                        .script_inflight
                        .lock()
                        .expect("script in-flight cache poisoned");
                    if inflight
                        .get(&key)
                        .is_some_and(|pending| Arc::ptr_eq(pending, &cell))
                    {
                        inflight.remove(&key);
                    }
                    result
                }
                #[cfg(target_arch = "wasm32")]
                self.prepare_script(fs, path, source, &key, fingerprints, program)
                    .await
            });
        }
        Box::pin(async move {
            Ok(PreparedLoad {
                bytes: None,
                imports: Default::default(),
                ..Default::default()
            })
        })
    }
}

async fn dependency_fingerprint(
    fs: &dyn ProjectFs,
    path: &Utf8Path,
    fingerprints: &dyn FingerprintLookup,
) -> Result<String, PipelineError> {
    if let Some(fingerprint) = fingerprints.fingerprint(path) {
        return Ok(fingerprint.to_owned());
    }
    let bytes = fs
        .read(path)
        .await
        .map_err(|error| PipelineError::Other(error.to_string()))?;
    Ok(salp_cache::hash(&bytes))
}

fn script_cache_slot(path: &Utf8Path, pipeline_key: &str) -> String {
    format!("{pipeline_key}\0{path}")
}

fn script_cache_key(path: &Utf8Path, source: &str, pipeline_key: &str) -> String {
    let mut hash = Sha256::new();
    hash.update(pipeline_key.as_bytes());
    hash.update([0]);
    hash.update(path.as_str().as_bytes());
    hash.update([0]);
    hash.update(source.as_bytes());
    salp_cache::digest_hex(hash.finalize())
}

#[cfg(all(test, feature = "native-quickjs"))]
mod cancellation_tests {
    use super::*;
    use salp_project_config::BuildMode;
    use std::collections::BTreeMap;

    #[test]
    fn infinite_generator_cancellation_is_typed_and_runtime_recovers() {
        let flag = Arc::new(AtomicBool::new(false));
        let worker_flag = flag.clone();
        let (ready, started) = std::sync::mpsc::channel();
        let (send, receive) = std::sync::mpsc::channel();
        let worker = std::thread::spawn(move || {
            let pipeline = BuiltinPipeline::new().with_cancellation(worker_flag.clone());
            ready.send(()).unwrap();
            let interrupted = pipeline.registry().load(
                "generator",
                Utf8Path::new("BP/loop.gen.js"),
                b"while (true) {}\nexport default {};",
                BuildMode::Debug,
                &BTreeMap::new(),
            );
            let cancelled = matches!(interrupted, Err(PipelineError::Cancelled));
            worker_flag.store(false, Ordering::Release);
            let recovered = pipeline
                .registry()
                .load(
                    "generator",
                    Utf8Path::new("BP/ok.gen.js"),
                    b"export default {};",
                    BuildMode::Debug,
                    &BTreeMap::new(),
                )
                .is_ok();
            let diagnostic = matches!(
                pipeline.registry().load(
                    "generator",
                    Utf8Path::new("BP/error.gen.js"),
                    b"throw new Error('cancelled rollback failed');\nexport default {};",
                    BuildMode::Debug,
                    &BTreeMap::new()
                ),
                Err(PipelineError::Diagnostic(_))
            );
            send.send((cancelled, recovered, diagnostic)).unwrap();
        });
        started
            .recv_timeout(std::time::Duration::from_secs(3))
            .unwrap();
        std::thread::sleep(std::time::Duration::from_millis(20));
        flag.store(true, Ordering::Release);
        assert_eq!(
            receive
                .recv_timeout(std::time::Duration::from_secs(3))
                .unwrap(),
            (true, true, true)
        );
        worker.join().unwrap();
    }
}

#[cfg(test)]
mod preparation_tests {
    use super::*;
    use salp_fs::{MemFs, ProjectFsExt};

    const GENERATOR: &[u8] = b"import { value } from './helper.js'; export default value;";
    const HELPER: &str = "export const value = { version: 1 };";

    #[tokio::test]
    async fn a_plugin_overriding_generator_owns_its_preparation_and_source_bytes() {
        let fs = MemFs::with_files([
            (
                "salp/extensions/custom/manifest.json",
                r#"{"id":"custom","name":"custom","version":"1.0.0","contributes":{"loaders":[{"name":"generator","path":"./hook.js"}]}}"#,
            ),
            (
                "salp/extensions/custom/hook.js",
                "export function load(path, source) { return { custom: source }; }",
            ),
        ]);
        let plugins = PluginRegistry::load(&fs).await.unwrap();
        let pipeline = BuiltinPipeline::with_plugins(plugins);
        let source = b"import './missing.js'; source owned by the plugin";
        let fingerprints = BTreeMap::<Utf8PathBuf, String>::new();
        let prepared = pipeline
            .prepare_load(
                &fs,
                "generator",
                Utf8Path::new("BP/custom.gen.js"),
                source,
                &PrepareContext::new(&fingerprints),
            )
            .await
            .unwrap();
        assert!(
            prepared.bytes.is_none(),
            "a builtin must not replace plugin input"
        );
        assert!(
            prepared.imports.is_empty(),
            "a builtin must not resolve plugin imports"
        );
        assert_eq!(pipeline.script_cache_profile(), (0, 0));
    }

    #[tokio::test]
    async fn dependency_fingerprints_are_consistent_with_and_without_inventory() {
        let fs = MemFs::with_files([("BP/helper.js", HELPER.as_bytes())]);
        let pipeline = BuiltinPipeline::new();
        let empty = BTreeMap::<Utf8PathBuf, String>::new();
        let inventory =
            BTreeMap::from([("BP/helper.js".into(), salp_cache::hash(HELPER.as_bytes()))]);
        let mut outputs = Vec::new();
        for fingerprints in [&empty, &inventory, &empty] {
            outputs.push(
                pipeline
                    .prepare_load(
                        &fs,
                        "generator",
                        Utf8Path::new("BP/main.gen.js"),
                        GENERATOR,
                        &PrepareContext::new(fingerprints),
                    )
                    .await
                    .unwrap()
                    .bytes,
            );
        }
        assert_eq!(outputs[0], outputs[1]);
        assert_eq!(outputs[1], outputs[2]);
        assert_eq!(pipeline.script_cache_profile(), (2, 1));
    }

    #[tokio::test]
    async fn completed_preparations_do_not_hide_dependency_edits() {
        let fs = MemFs::with_files([("BP/helper.js", HELPER.as_bytes())]);
        let pipeline = BuiltinPipeline::new();
        let fingerprints = BTreeMap::<Utf8PathBuf, String>::new();
        let ctx = PrepareContext::new(&fingerprints);
        let path = Utf8Path::new("BP/main.gen.js");
        let first = pipeline
            .prepare_load(&fs, "generator", path, GENERATOR, &ctx)
            .await
            .unwrap();
        fs.write_string(
            Utf8Path::new("BP/helper.js"),
            "export const value = { version: 2 };",
        )
        .await
        .unwrap();
        let second = pipeline
            .prepare_load(&fs, "generator", path, GENERATOR, &ctx)
            .await
            .unwrap();
        assert_ne!(first.bytes, second.bytes);
        assert!(String::from_utf8(second.bytes.unwrap())
            .unwrap()
            .contains("version: 2"));
        assert_eq!(pipeline.script_cache_profile(), (0, 2));
        #[cfg(not(target_arch = "wasm32"))]
        assert!(pipeline.script_inflight.lock().unwrap().is_empty());
    }

    #[tokio::test]
    async fn an_edited_generator_replaces_its_cached_preparation() {
        let fs = MemFs::with_files([("BP/helper.js", HELPER.as_bytes())]);
        let pipeline = BuiltinPipeline::new();
        let fingerprints = BTreeMap::<Utf8PathBuf, String>::new();
        let ctx = PrepareContext::new(&fingerprints);
        let path = Utf8Path::new("BP/main.gen.js");
        for revision in 0..5 {
            let source = format!(
                "// revision {revision}\n{}",
                std::str::from_utf8(GENERATOR).unwrap()
            );
            pipeline
                .prepare_load(&fs, "generator", path, source.as_bytes(), &ctx)
                .await
                .unwrap();
        }
        assert_eq!(pipeline.script_cache.lock().unwrap().len(), 1);
        pipeline
            .prepare_load(&fs, "generator", path, GENERATOR, &ctx)
            .await
            .unwrap();
        assert_eq!(pipeline.script_cache_profile(), (0, 6));
    }

    #[tokio::test]
    async fn failed_preparations_can_retry_after_dependencies_are_fixed() {
        let fs = MemFs::with_files([("BP/helper.js", b"export const = ;".as_slice())]);
        let pipeline = BuiltinPipeline::new();
        let fingerprints = BTreeMap::<Utf8PathBuf, String>::new();
        let ctx = PrepareContext::new(&fingerprints);
        let path = Utf8Path::new("BP/main.gen.js");
        assert!(pipeline
            .prepare_load(&fs, "generator", path, GENERATOR, &ctx)
            .await
            .is_err());
        #[cfg(not(target_arch = "wasm32"))]
        assert!(pipeline.script_inflight.lock().unwrap().is_empty());
        fs.write_string(Utf8Path::new("BP/helper.js"), HELPER)
            .await
            .unwrap();
        assert!(pipeline
            .prepare_load(&fs, "generator", path, GENERATOR, &ctx)
            .await
            .is_ok());
        assert_eq!(pipeline.script_cache_profile(), (0, 2));
    }
}
