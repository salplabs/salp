//! Built-in loader, transformer, and encoder registrations.

use std::sync::Arc;

use salp_pipeline::{
    encode_content, EncodeCx, Encoder, LoadCx, LoadOutput, Loader, LoaderId, ModuleContent,
    PipelineError, PluginRegistry, RegistrationKind, Source, TransformCx, Transformer,
    TransformerId,
};

use crate::loaders::{self, LoaderError};
use crate::transformers::{self, TransformError};
use salp_project_config::builtins::{BuiltinLoader, BuiltinTransformer};

macro_rules! builtin_loader {
    ($ty:ident, $builtin:path, |$cx:ident, $input:ident| $body:expr) => {
        struct $ty;

        impl Loader for $ty {
            fn id(&self) -> LoaderId {
                LoaderId::new($builtin.name())
            }

            fn load(&self, $cx: &mut LoadCx, $input: &Source) -> Result<LoadOutput, PipelineError> {
                $body.map_err(loader_error)
            }
        }
    };
}

builtin_loader!(JsonLoader, BuiltinLoader::Json, |cx, input| {
    loaders::load_json(&input.path, &input.bytes, cx.mode(), cx.options())
});
builtin_loader!(LangLoader, BuiltinLoader::Lang, |_cx, input| {
    loaders::load_lang(&input.path, &input.bytes)
});
builtin_loader!(
    UnbundledScriptLoader,
    BuiltinLoader::UnbundledScript,
    |cx, input| loaders::load_unbundled_script(&input.path, &input.bytes, cx.mode(), cx.options())
);
builtin_loader!(ScriptLoader, BuiltinLoader::Script, |_cx, input| {
    crate::script_bundle::load(&input.bytes)
});
builtin_loader!(GeneratorLoader, BuiltinLoader::Generator, |cx, input| {
    loaders::load_generator(&input.path, &input.bytes, cx.mode(), cx.cancellation())
});

struct BytesLoader;
impl Loader for BytesLoader {
    fn id(&self) -> LoaderId {
        LoaderId::new(BuiltinLoader::Bytes.name())
    }
    fn load(&self, _cx: &mut LoadCx, input: &Source) -> Result<LoadOutput, PipelineError> {
        Ok(LoadOutput {
            content: ModuleContent::bytes(input.bytes.clone()),
            output_path: input.path.clone(),
            passthrough: true,
            omit: false,
            transformers: vec![],
            children: vec![],
            virtual_files: vec![],
            format: None,
            generator_profile: None,
        })
    }
}

macro_rules! builtin_transformer {
    ($ty:ident, $builtin:path, $apply:path) => {
        struct $ty;

        impl Transformer for $ty {
            fn id(&self) -> TransformerId {
                TransformerId::new($builtin.name())
            }

            fn transform(
                &self,
                cx: &mut TransformCx<'_>,
                content: ModuleContent,
            ) -> Result<ModuleContent, PipelineError> {
                $apply(content, cx).map_err(|TransformError(message)| PipelineError::other(message))
            }
        }
    };
}

builtin_transformer!(
    ImportTransformer,
    BuiltinTransformer::Import,
    transformers::import
);
builtin_transformer!(
    ExtendTransformer,
    BuiltinTransformer::Extend,
    transformers::extend
);
builtin_transformer!(
    OmitTransformer,
    BuiltinTransformer::Omit,
    transformers::omit
);
builtin_transformer!(
    DebugTransformer,
    BuiltinTransformer::Debug,
    transformers::debug
);

struct DefaultEncoder;

impl Encoder for DefaultEncoder {
    fn encode(
        &self,
        cx: &EncodeCx,
        content: &ModuleContent,
    ) -> Result<Option<Vec<u8>>, PipelineError> {
        Ok(Some(
            crate::embedded::encode(&Default::default(), &cx.path, content, cx.mode)
                .unwrap_or_else(|| encode_content(content, cx.mode)),
        ))
    }
}

fn loader_error(error: LoaderError) -> PipelineError {
    match error {
        LoaderError::Script(err) => PipelineError::Diagnostic(Box::new(err)),
        LoaderError::Json(err) => PipelineError::Diagnostic(Box::new(err)),
        LoaderError::Transformer(err) => PipelineError::Diagnostic(Box::new(err)),
        LoaderError::Message(msg) => PipelineError::other(msg),
    }
}

pub(crate) fn register_builtins(registry: &mut PluginRegistry) {
    for builtin in BuiltinLoader::ALL
        .iter()
        .copied()
        .filter(|id| id.capabilities().registered)
    {
        let loader: Arc<dyn Loader> = match builtin {
            BuiltinLoader::Passthrough => continue,
            BuiltinLoader::Bytes => Arc::new(BytesLoader),
            BuiltinLoader::Json => Arc::new(JsonLoader),
            BuiltinLoader::Lang => Arc::new(LangLoader),
            BuiltinLoader::UnbundledScript => Arc::new(UnbundledScriptLoader),
            BuiltinLoader::Script => Arc::new(ScriptLoader),
            BuiltinLoader::Generator => Arc::new(GeneratorLoader),
        };
        registry.register_loader(loader, RegistrationKind::Builtin, None);
    }
    for builtin in BuiltinTransformer::ALL {
        let transformer: Arc<dyn Transformer> = match builtin {
            BuiltinTransformer::Import => Arc::new(ImportTransformer),
            BuiltinTransformer::Extend => Arc::new(ExtendTransformer),
            BuiltinTransformer::Omit => Arc::new(OmitTransformer),
            BuiltinTransformer::Debug => Arc::new(DebugTransformer),
        };
        registry.register_transformer(transformer, RegistrationKind::Builtin, None);
    }
    registry.register_finalizer(
        Arc::new(crate::pack_contents::PackContentsFinalizer),
        "builtin/packContents".into(),
        None,
        None,
    );
    registry.set_builtin_default_encoder(Arc::new(DefaultEncoder));
}
