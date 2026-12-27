//! A pure query failure must never be retried through the host pipeline.
#![cfg(feature = "build")]

use salp_fs::{MemFs, ProjectFsExt};
use salp_pipeline::{
    BuildPipeline, LoadCx, LoadOutput, Loader, LoaderId, ModuleContent, PipelineError,
    PluginRegistry, RegistrationKind, Source,
};
use salp_project::{build_project, host_error_from_build, BuildError, BuildOptions};
use std::sync::{
    atomic::{AtomicUsize, Ordering},
    Arc,
};

struct CountedLoader {
    name: &'static str,
    calls: Arc<AtomicUsize>,
}
impl Loader for CountedLoader {
    fn id(&self) -> LoaderId {
        LoaderId::new(self.name)
    }
    fn load(&self, _: &mut LoadCx, source: &Source) -> Result<LoadOutput, PipelineError> {
        self.calls.fetch_add(1, Ordering::SeqCst);
        Ok(LoadOutput::plain(
            ModuleContent::bytes(source.bytes.clone()),
            vec![],
            source.path.clone(),
            true,
        ))
    }
}
#[tokio::test]
async fn failed_builtin_queries_keep_diagnostics_without_host_loader_retry() {
    for (loader, path, source, rich) in [
        ("json", "BP/bad.json", "{\"😀\":1,}", true),
        (
            "json",
            "BP/directive.json",
            "/* 😀 @<omit=true> */\n{}",
            true,
        ),
        ("lang", "BP/bad.lang", "## @import<broken>\nkey=value", true),
    ] {
        let calls = Arc::new(AtomicUsize::new(0));
        let mut registry = PluginRegistry::empty();
        registry.register_loader(
            Arc::new(CountedLoader {
                name: loader,
                calls: Arc::clone(&calls),
            }),
            RegistrationKind::Builtin,
            None,
        );
        let output = Arc::new(MemFs::new());
        output
            .write_string(camino::Utf8Path::new("sentinel.txt"), "unchanged")
            .await
            .unwrap();
        let config = serde_json::json!({ "name":"Failure", "packs":{"behavior":"BP"}, "salp":{"build":{"loaders":[{"name":loader,"include":["BP/**/*"]}]}}}).to_string();
        let result = build_project(
            Arc::new(MemFs::with_files([(path, source.as_bytes().to_vec())])),
            output.clone(),
            &config,
            BuildOptions::default(),
            &registry,
        )
        .await;
        assert_eq!(
            calls.load(Ordering::SeqCst),
            0,
            "pure {loader} failure retried through host"
        );
        let error = result.expect_err("malformed source must fail");
        assert!(
            matches!(&error, BuildError::Query(salp_project::queries::BuildQueryError::Load { path: failed, loader: kind, .. }) if failed == path && kind == loader),
            "{error:?}"
        );
        let wire = host_error_from_build(error);
        assert_eq!(wire.code, salp_protocol::ErrorCode::InvalidInput);
        assert_eq!(wire.paths, [path]);
        let report = wire.diagnostic.expect("structured diagnostic");
        if rich {
            let captured = report.source.expect("original source");
            assert_eq!(captured.name.as_deref(), Some(path));
            assert_eq!(captured.text, source);
            assert!(!report.labels.is_empty());
            assert!(report
                .labels
                .iter()
                .all(|label| label.offset + label.length <= source.len()));
            assert!(report.help.is_some());
        }
        assert_eq!(
            output
                .read_to_string(camino::Utf8Path::new("sentinel.txt"))
                .await
                .unwrap(),
            "unchanged"
        );
    }
}

#[tokio::test]
async fn host_required_plugin_loads_still_execute_on_the_host() {
    let calls = Arc::new(AtomicUsize::new(0));
    let mut registry = salp_std::BuiltinPipeline::new().registry().clone();
    registry.register_loader(
        Arc::new(CountedLoader {
            name: "custom",
            calls: Arc::clone(&calls),
        }),
        RegistrationKind::Plugin,
        Some("custom".into()),
    );
    let config = r#"{"name":"Host","packs":{"behavior":"BP"},"salp":{"build":{"loaders":[{"name":"custom","include":["BP/**/*"]}]}}}"#;
    build_project(
        Arc::new(MemFs::with_files([("BP/a.txt", b"host source".to_vec())])),
        Arc::new(MemFs::new()),
        config,
        BuildOptions::default(),
        &registry,
    )
    .await
    .unwrap();
    assert_eq!(calls.load(Ordering::SeqCst), 1);
}
