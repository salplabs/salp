//! Pure loads of builtin loaders.
//! The host selects registered builtins; prepared plugin values stay in the
//! module graph and enter the actual transform/encode inputs.

use std::collections::BTreeMap;
use std::sync::Arc;

use camino::Utf8Path;
use salp_pipeline::{LoadOutput, ModuleContent};
use salp_project_config::builtins::BuiltinLoader;
use salp_project_config::BuildMode;

use super::error::BuildQueryError;

/// The `options` of a file's loader, which a builtin's load may read. Files of
/// one loader share them.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub(crate) struct LoaderOptions(Option<Arc<BTreeMap<String, serde_json::Value>>>);

impl LoaderOptions {
    pub(crate) fn new(options: Option<&BTreeMap<String, serde_json::Value>>) -> Self {
        Self(
            options
                .filter(|options| !options.is_empty())
                .map(|options| Arc::new(options.clone())),
        )
    }

    /// Whether these are `options`.
    pub(crate) fn matches(&self, options: Option<&BTreeMap<String, serde_json::Value>>) -> bool {
        self.0.as_deref() == options.filter(|options| !options.is_empty())
    }

    fn get(&self) -> &BTreeMap<String, serde_json::Value> {
        static EMPTY: BTreeMap<String, serde_json::Value> = BTreeMap::new();
        self.0.as_deref().unwrap_or(&EMPTY)
    }
}

/// Load text with the builtin implementation the host registry selected.
/// Plugin overrides and side-effecting loaders never enter here.
pub(crate) fn load_text(
    path: &Utf8Path,
    source: &salp_revision::Revision,
    loader: BuiltinLoader,
    mode: BuildMode,
    options: &LoaderOptions,
) -> Result<LoadOutput, BuildQueryError> {
    match loader {
        BuiltinLoader::Json => salp_pipeline::load_json_text(path, source, mode, options.get()),
        // The module shares the input's text allocation.
        BuiltinLoader::Lang => salp_pipeline::load_lang_shared(path, source.clone()),
        BuiltinLoader::Bytes | BuiltinLoader::Passthrough => Ok(LoadOutput::plain(
            ModuleContent::Bytes(salp_fs::SharedSource::Text(source.clone())),
            Vec::new(),
            path.to_path_buf(),
            true,
        )),
        _ => unreachable!("effecting loaders must execute on the host"),
    }
    .map_err(|error| BuildQueryError::load(path.as_str(), loader.name(), error))
}

#[cfg(test)]
mod tests {
    use super::*;
    use salp_revision::Revision;

    fn load(
        path: &str,
        source: &Revision,
        loader: BuiltinLoader,
        mode: BuildMode,
    ) -> Result<LoadOutput, BuildQueryError> {
        load_text(path.into(), source, loader, mode, &LoaderOptions::default())
    }

    #[test]
    fn failures_keep_native_diagnostics_and_never_go_stale() {
        use miette::Diagnostic;
        let captured = |error: &BuildQueryError| {
            let span = error
                .source_code()
                .unwrap()
                .read_span(&(0, 0).into(), 0, usize::MAX)
                .unwrap();
            (span.name().map(str::to_owned), span.data().to_vec())
        };
        let source = Revision::from("{\"😀\":1,}");
        // The second load knows of the issues and still reports them.
        for _ in 0..2 {
            let error = load(
                "BP/bad.json",
                &source,
                BuiltinLoader::Json,
                BuildMode::Production,
            )
            .unwrap_err();
            assert!(error.labels().unwrap().next().is_some());
            assert!(error.help().is_some());
            assert_eq!(
                captured(&error),
                (Some("BP/bad.json".into()), source.as_bytes().to_vec())
            );
        }
    }

    #[test]
    fn json_dev_passthrough_accepts_comments_and_rejects_malformed_json() {
        let json = BuiltinLoader::Json;
        let source = Revision::from("{ /* c */ \"a\": 1 }");
        let loaded = load("BP/a.json", &source, json, BuildMode::Debug).unwrap();
        assert!(loaded.passthrough);
        assert!(matches!(
            &loaded.content,
            ModuleContent::Source {
                text,
                passthrough: true,
            } if text.same(&source)
        ));
        assert!(load("BP/a.json", &"{".into(), json, BuildMode::Debug).is_err());
    }

    #[test]
    fn options_add_transformers_to_an_unchanged_source() {
        let source = Revision::from("{}");
        let options = BTreeMap::from([("transformers".into(), serde_json::json!(["@loop"]))]);
        for enabled in [false, true, false] {
            let loaded = load_text(
                "BP/a.json".into(),
                &source,
                BuiltinLoader::Json,
                BuildMode::Production,
                &LoaderOptions::new(enabled.then_some(&options)),
            )
            .unwrap();
            assert_eq!(loaded.transformers.len(), usize::from(enabled));
        }
    }

    #[test]
    fn a_lang_load_shares_the_input_allocation() {
        let source = Revision::from("demo.a=A\n");
        let loaded = load(
            "RP/texts/en_US.lang",
            &source,
            BuiltinLoader::Lang,
            BuildMode::Production,
        )
        .unwrap();
        let ModuleContent::Lang(text) = &loaded.content else {
            panic!("lang stays lang");
        };
        assert!(text.segments()[0].same(&source));
    }
}
