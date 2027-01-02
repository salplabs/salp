//! [`BuiltinPipeline`]: built-in and project plugin registrations and the
//! preparation of generator scripts.

use camino::Utf8Path;
use salp_fs::ProjectFs;
use salp_pipeline::{BuildPipeline, PipelineError, PrepareContext, PreparedLoad};
use salp_project_config::builtins::LoadPreparation;
use std::future::Future;
use std::pin::Pin;
use std::sync::{atomic::AtomicBool, Arc};

use crate::plugins::PluginRegistry;

#[derive(Clone)]
pub struct BuiltinPipeline {
    pub plugins: PluginRegistry,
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
        Self::with_plugins(PluginRegistry::default())
    }

    pub fn with_plugins(plugins: PluginRegistry) -> Self {
        Self { plugins }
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
        if preparation == LoadPreparation::Generator
            && matches!(path.extension(), Some("js" | "mjs" | "ts" | "mts"))
        {
            return Box::pin(async move {
                if !self.plugins.may_run_generators() {
                    return Err(PipelineError::other(
                        salp_project_config::extension::SCRIPTS_BLOCKED,
                    ));
                }
                let source = std::str::from_utf8(bytes)
                    .map_err(|error| PipelineError::Other(error.to_string()))?;
                let prepared =
                    crate::plugins::prepare_generator_source(fs, path, source, ctx.compiler)
                        .await?;
                Ok(PreparedLoad {
                    bytes: Some(prepared.source.into_bytes()),
                    imports: prepared
                        .dependencies
                        .into_iter()
                        .map(|(path, read)| (path, Some(read)))
                        .collect(),
                    absent: prepared.absent,
                    ..Default::default()
                })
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

#[cfg(all(test, feature = "native-quickjs"))]
mod cancellation_tests {
    use super::*;
    use salp_project_config::BuildMode;
    use std::collections::BTreeMap;
    use std::sync::atomic::Ordering;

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
        let prepared = pipeline
            .prepare_load(
                &fs,
                "generator",
                Utf8Path::new("BP/custom.gen.js"),
                source,
                &PrepareContext::new(),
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
    }

    #[tokio::test]
    async fn a_preparation_reads_its_dependencies_again() {
        let fs = MemFs::with_files([("BP/helper.js", HELPER.as_bytes())]);
        let pipeline = BuiltinPipeline::new();
        let ctx = PrepareContext::new();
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
    }

    #[tokio::test]
    async fn failed_preparations_can_retry_after_dependencies_are_fixed() {
        let fs = MemFs::with_files([("BP/helper.js", b"export const = ;".as_slice())]);
        let pipeline = BuiltinPipeline::new();
        let ctx = PrepareContext::new();
        let path = Utf8Path::new("BP/main.gen.js");
        assert!(pipeline
            .prepare_load(&fs, "generator", path, GENERATOR, &ctx)
            .await
            .is_err());
        fs.write_string(Utf8Path::new("BP/helper.js"), HELPER)
            .await
            .unwrap();
        assert!(pipeline
            .prepare_load(&fs, "generator", path, GENERATOR, &ctx)
            .await
            .is_ok());
    }
}
