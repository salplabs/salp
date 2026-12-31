pub use salp_pipeline::TransformError;
pub(crate) use salp_pipeline::{extend, import, omit};
use salp_pipeline::{ModuleContent, TransformCx};

pub use salp_workspace::{transformer_catalog, TransformerCatalogEntry};

/// `@debug`: annotate JSON content for inspection.
pub(crate) fn debug(
    content: ModuleContent,
    ctx: &mut TransformCx<'_>,
) -> Result<ModuleContent, TransformError> {
    let value = content
        .into_json()
        .ok_or_else(|| TransformError("expected JSON content for @debug".into()))?;
    Ok(ModuleContent::json(crate::debug::apply_debug(
        value,
        ctx.args,
        ctx.options,
    )))
}

#[cfg(test)]
mod tests {
    use super::*;
    use salp_pipeline::{PipelineError, PluginRegistry, TransformSession};
    use serde_json::{json, Value};
    use std::collections::BTreeMap;

    fn apply(
        name: &str,
        content: ModuleContent,
        file_path: &str,
        args: &[String],
        options: &BTreeMap<String, Value>,
        session: &mut TransformSession,
    ) -> Result<ModuleContent, PipelineError> {
        let mut registry = PluginRegistry::empty();
        crate::builtins::register_builtins(&mut registry);
        let mut ctx = TransformCx::new(file_path, args, options, session);
        registry.transform(name, content, &mut ctx)
    }

    #[test]
    fn transformer_catalog_covers_every_built_in_name() {
        let catalog = transformer_catalog();
        let names: Vec<&str> = catalog.iter().map(|entry| entry.name.as_str()).collect();
        assert_eq!(names, ["import", "extend", "omit", "debug"]);
        for entry in &catalog {
            assert!(!entry.detail.is_empty());
            assert!(entry.snippet.starts_with('@'));
        }
    }

    /// Editors report an option that isn't in the catalog as unknown.
    #[test]
    fn import_and_extend_offer_the_options_they_know() {
        for entry in &transformer_catalog()[..2] {
            let options: Vec<&str> = entry.options.iter().map(|o| o.name.as_str()).collect();
            assert_eq!(options, ["omit", "array"], "{}", entry.name);
        }
    }

    #[test]
    fn import_merges_dependency() {
        let content = ModuleContent::json(json!({"a": 1}));
        let args = vec!["./base.json".to_string()];
        let options = BTreeMap::new();
        let mut session = TransformSession {
            dependencies: [(
                "./base.json".to_string(),
                ModuleContent::json(json!({"b": 2})),
            )]
            .into(),
            ..Default::default()
        };
        let out = apply(
            "import",
            content,
            "file.json",
            &args,
            &options,
            &mut session,
        )
        .unwrap();
        assert_eq!(out.to_json().unwrap(), json!({"a": 1, "b": 2}));
        assert!(!session.omit_file);
    }

    #[test]
    fn extend_overlays_file_and_can_replace_arrays() {
        let content = ModuleContent::json(json!({"name": "file", "values": [2]}));
        let args = vec!["base.json".to_string()];
        let options = BTreeMap::from([("array".to_string(), json!("replace"))]);
        let mut session = TransformSession {
            dependencies: [(
                "base.json".to_string(),
                ModuleContent::json(json!({"name": "base", "values": [1], "base": true})),
            )]
            .into(),
            ..Default::default()
        };
        let out = apply(
            "extend",
            content,
            "file.json",
            &args,
            &options,
            &mut session,
        )
        .unwrap();
        assert_eq!(
            out.to_json(),
            Some(json!({"name": "file", "values": [2], "base": true}))
        );
    }

    /// A lang import copies no text: the file and each lang dependency stay
    /// their own shared segments until the module is encoded.
    #[test]
    fn lang_import_appends_shared_segments_without_copying_text() {
        let file: salp_revision::Revision = "demo.self=Self\n".into();
        let base: salp_revision::Revision = "demo.base=Base\n".into();
        let args = vec!["base.lang".to_string()];
        let mut session = TransformSession {
            dependencies: [(
                "base.lang".to_string(),
                ModuleContent::shared_lang(base.clone()),
            )]
            .into(),
            ..Default::default()
        };
        let out = apply(
            "import",
            ModuleContent::shared_lang(file.clone()),
            "self.lang",
            &args,
            &BTreeMap::new(),
            &mut session,
        )
        .unwrap();
        let ModuleContent::Lang(text) = out else {
            panic!("lang stays lang");
        };
        let segments = text.segments();
        assert_eq!(segments.len(), 2);
        assert!(segments[0].same(&file));
        assert!(segments[1].same(&base));
        assert_eq!(*text, *"demo.self=Self\ndemo.base=Base\n");
    }

    #[test]
    fn lang_import_appends_dependencies_and_omits_requested_files() {
        let content = ModuleContent::lang("demo.self=Self");
        let args = vec!["base.lang".to_string(), "json.json".to_string()];
        let options = BTreeMap::from([("omit".to_string(), json!(true))]);
        let mut session = TransformSession {
            dependencies: [
                (
                    "base.lang".to_string(),
                    ModuleContent::lang("demo.base=Base\n"),
                ),
                (
                    "json.json".to_string(),
                    ModuleContent::json(json!({"value": 1})),
                ),
            ]
            .into(),
            ..Default::default()
        };
        let out = apply(
            "import",
            content,
            "self.lang",
            &args,
            &options,
            &mut session,
        )
        .unwrap();
        assert!(matches!(
            out,
            ModuleContent::Lang(text)
                if text.as_ref() == "demo.self=Self\ndemo.base=Base\n{\"value\":1}"
        ));
        assert_eq!(
            session
                .omitted_deps
                .into_iter()
                .map(|path| path.to_string())
                .collect::<Vec<_>>(),
            args
        );
    }

    #[test]
    fn omit_and_invalid_transformer_are_reported() {
        let args = vec![];
        let options = BTreeMap::new();
        let content = ModuleContent::json(json!({"a": 1}));
        {
            let mut session = TransformSession::default();
            assert_eq!(
                apply(
                    "omit",
                    content.clone(),
                    "file.json",
                    &args,
                    &options,
                    &mut session
                )
                .unwrap()
                .to_json(),
                content.to_json()
            );
            assert!(session.omit_file);
        }
        let mut session = TransformSession::default();
        let err = apply(
            "unknown",
            content,
            "file.json",
            &args,
            &options,
            &mut session,
        )
        .unwrap_err();
        assert_eq!(err.to_string(), "unknown transformer `@unknown`");
    }
}
