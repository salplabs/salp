//! Loaders, transformers and finalizers written in Rust and run as
//! WebAssembly guests.

use std::sync::atomic::AtomicBool;
use std::sync::Arc;

use camino::Utf8PathBuf;
use salp_extension_host::{
    BuildMode, Content, EncodeInput, ExtensionError, ExtensionModule, FinalizeRequest, HookContent,
    LoadContent, LoadInput, OwnedContent, TransformInput,
};
use salp_pipeline::{
    ContentKind, EncodeCx, Encoder, FinalizeCx, FinalizedFile, Finalizer, LoadCx, LoadOutput,
    Loader, LoaderId, ModuleContent, PipelineError, Source, TransformCx, Transformer,
    TransformerId,
};

fn hook_content(kind: ContentKind, bytes: &[u8]) -> HookContent<'_> {
    let utf8 = || std::str::from_utf8(bytes).expect("text module content is UTF-8");
    match kind {
        ContentKind::Json => Content::Json(utf8()),
        ContentKind::Lang | ContentKind::JavaScript => Content::Text(utf8()),
        ContentKind::Bytes => Content::Bytes(bytes),
    }
}

/// The guest's view of `contents` by index, as bytes made only when read,
/// recording the indexes it read in `observed`.
fn input_reader(
    contents: Vec<Option<ModuleContent>>,
    observed: Option<Arc<std::sync::Mutex<std::collections::BTreeSet<u32>>>>,
) -> salp_extension_host::InputReader {
    Arc::new(move |index| {
        let content = contents.get(index as usize)?.as_ref()?;
        if let Some(observed) = &observed {
            observed.lock().expect("input reads").insert(index);
        }
        Some(content.transformed_bytes().into_owned())
    })
}

/// A loader or transformer call's result: the hook's own error as
/// `{path}: {message}`, a failure of the guest itself naming the hook.
fn guest_result<T>(
    path: &str,
    hook: impl FnOnce() -> String,
    result: Result<Result<T, String>, ExtensionError>,
) -> Result<T, PipelineError> {
    match result {
        Ok(Ok(value)) => Ok(value),
        Ok(Err(message)) => Err(PipelineError::other(format!("{path}: {message}"))),
        Err(ExtensionError::Cancelled) => Err(PipelineError::Cancelled),
        Err(error) => Err(PipelineError::other(format!("{path}: {}: {error}", hook()))),
    }
}

fn module_content(
    value: OwnedContent,
    hook: &str,
    name: &str,
    path: &str,
) -> Result<ModuleContent, PipelineError> {
    match value {
        Content::Json(json) => salp_json::JsonDocument::parse_strict(json, None)
            .map(|document| ModuleContent::document(document, false))
            .map_err(|_| {
                PipelineError::other(format!(
                    "{path}: {hook} `{name}` returned content that is not JSON"
                ))
            }),
        Content::Text(text) => Ok(ModuleContent::lang(text)),
        Content::Bytes(bytes) => Ok(ModuleContent::bytes(bytes)),
    }
}

pub(crate) struct WasmLoader {
    pub name: String,
    pub module: ExtensionModule,
    pub format: String,
    pub cancellation: Arc<AtomicBool>,
}

impl Loader for WasmLoader {
    fn id(&self) -> LoaderId {
        LoaderId::new(self.name.clone())
    }

    fn load(&self, cx: &mut LoadCx, input: &Source) -> Result<LoadOutput, PipelineError> {
        let path = input.path.as_str();
        let options = serde_json::to_string(cx.options()).expect("options are JSON");
        let request = LoadInput {
            path,
            source: &input.bytes,
            options: &options,
        };
        let response = guest_result(
            path,
            || format!("loader `{}`", self.name),
            self.module
                .run_loader(&self.name, &request, Some(&self.cancellation)),
        )?;
        let (content, transformers, passthrough) = match response.loaded.content {
            LoadContent::Content {
                value,
                transformers,
            } => (
                module_content(value, "loader", &self.name, path)?,
                crate::plugins::parse_transformer_headers(&input.path, &transformers)?,
                false,
            ),
            LoadContent::Passthrough => {
                (ModuleContent::bytes(input.bytes.clone()), Vec::new(), true)
            }
        };
        Ok(LoadOutput {
            content,
            transformers,
            output_path: Utf8PathBuf::from(response.output_path),
            passthrough,
            omit: response.loaded.omit_file,
            children: vec![],
            virtual_files: crate::plugins::virtual_file_inputs(
                response
                    .loaded
                    .virtual_files
                    .into_iter()
                    .map(|file| (file.path, file.content)),
            ),
            format: Some(self.format.clone()),
            generator_profile: None,
        })
    }
}

impl Encoder for WasmLoader {
    /// The guest is told passthrough files never reach it.
    fn encodes_passthrough(&self) -> bool {
        false
    }

    fn encode(
        &self,
        cx: &EncodeCx,
        content: &ModuleContent,
    ) -> Result<Option<Vec<u8>>, PipelineError> {
        let bytes = content.transformed_bytes();
        let input = EncodeInput {
            path: &cx.path,
            mode: match cx.mode {
                salp_project_config::BuildMode::Debug => BuildMode::Debug,
                salp_project_config::BuildMode::Production => BuildMode::Production,
            },
            content: hook_content(content.kind(), &bytes),
        };
        match self
            .module
            .encode(&self.name, &input, Some(&self.cancellation))
        {
            Ok(Ok(Some(encoded))) => Ok(Some(encoded)),
            // A declined file gets the project's default encoder, as a loader
            // without `encode` would.
            Ok(Ok(None)) => match &cx.default {
                Some(default) => default.encode(cx, content),
                None => Ok(Some(salp_pipeline::encode_content(content, cx.mode))),
            },
            Ok(Err(error)) => Err(PipelineError::other(format!(
                "{}: encoder `{}`: {error}",
                cx.path, self.name
            ))),
            Err(ExtensionError::Cancelled) => Err(PipelineError::Cancelled),
            Err(error) => Err(PipelineError::other(format!(
                "{}: encoder `{}`: {error}",
                cx.path, self.name
            ))),
        }
    }
}

pub(crate) struct WasmTransformer {
    pub name: String,
    pub module: ExtensionModule,
    pub cancellation: Arc<AtomicBool>,
}

impl Transformer for WasmTransformer {
    fn id(&self) -> TransformerId {
        TransformerId::new(self.name.clone())
    }

    /// The registry calls this only with arguments to resolve.
    fn resolve_arguments(&self, path: &str, arguments: &mut [String]) -> Result<(), PipelineError> {
        let resolved = match self.module.resolve_transformer(
            &self.name,
            path,
            arguments,
            Some(&self.cancellation),
        ) {
            Ok(result) => result,
            Err(ExtensionError::Cancelled) => return Err(PipelineError::Cancelled),
            Err(error) => Err(error.to_string()),
        }
        .map_err(|error| {
            PipelineError::other(format!(
                "{path}: transformer `@{}` resolver: {error}",
                self.name
            ))
        })?;
        if resolved.len() != arguments.len() {
            return Err(PipelineError::other(format!(
                "{path}: transformer `@{}` resolver returned the wrong argument count",
                self.name
            )));
        }
        for (argument, resolved) in arguments.iter_mut().zip(resolved) {
            *argument = resolved;
        }
        Ok(())
    }

    fn transform(
        &self,
        cx: &mut TransformCx<'_>,
        content: ModuleContent,
    ) -> Result<ModuleContent, PipelineError> {
        let path = cx.file_path;
        let bytes = content.transformed_bytes();
        let read = input_reader(
            cx.args.iter().map(|arg| cx.get_dependency(arg)).collect(),
            None,
        );
        let options = serde_json::to_string(cx.options).expect("options are JSON");
        let arguments_json = cx
            .argument_values
            .map(|values| serde_json::to_string(values).expect("arguments are JSON"));
        let input = TransformInput {
            path,
            content: hook_content(content.kind(), &bytes),
            args: cx.args.iter().map(String::as_str).collect(),
            arguments_json: arguments_json.as_deref(),
            options: &options,
        };
        let output = guest_result(
            path,
            || format!("transformer `@{}`", self.name),
            self.module
                .transform(&self.name, &input, read, Some(&self.cancellation)),
        )?;
        let content = if let Some(value) = output.content {
            module_content(value, "transformer", &format!("@{}", self.name), path)?
        } else {
            content
        };
        for dependency in output.omit_dependencies {
            cx.omit_resolved_dependency(&self.name, &dependency)?;
        }
        if output.omit_file {
            cx.omit_file();
        }
        Ok(content)
    }
}

pub(crate) struct WasmFinalizer {
    pub name: String,
    pub module: ExtensionModule,
    pub cancellation: Arc<AtomicBool>,
}

impl Finalizer for WasmFinalizer {
    fn id(&self) -> String {
        self.name.clone()
    }

    fn finalize(&self, cx: &mut FinalizeCx<'_>) -> Result<Vec<FinalizedFile>, PipelineError> {
        let pack = cx.pack;
        // Keep content handles in the host and serialize only files the guest reads.
        let contents = pack
            .files
            .iter()
            .map(|file| cx.content(file))
            .collect::<Vec<_>>();
        let reads = Arc::new(std::sync::Mutex::new(std::collections::BTreeSet::new()));
        let read = input_reader(contents, Some(Arc::clone(&reads)));
        let options = serde_json::to_string(cx.options).expect("options are JSON");
        let request = FinalizeRequest {
            id: pack.id,
            root: pack.root,
            options: &options,
            files: pack.files,
        };
        let response =
            match self
                .module
                .finalize(&self.name, &request, read, Some(&self.cancellation))
            {
                Ok(Ok(response)) => response,
                Ok(Err(message)) => {
                    return Err(PipelineError::other(format!(
                        "{}: finalizer `{}`: {message}",
                        pack.root, self.name
                    )))
                }
                Err(ExtensionError::Cancelled) => return Err(PipelineError::Cancelled),
                Err(error) => {
                    return Err(PipelineError::other(format!(
                        "{}: finalizer `{}`: {error}",
                        pack.root, self.name
                    )))
                }
            };
        for &index in reads.lock().expect("pack reads").iter() {
            cx.record_read(&pack.files[index as usize]);
        }
        Ok(response
            .files
            .into_iter()
            .map(|file| crate::plugins::finalized_file(file.path, file.content))
            .collect())
    }
}
