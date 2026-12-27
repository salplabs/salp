//! Loaders backed by an extension language: the content of a source is the
//! language's document, and a syntax problem stops the build.

use std::sync::atomic::AtomicBool;
use std::sync::Arc;

use camino::Utf8PathBuf;
use salp_extension_host::{ExtensionError, LanguageDefinition};
use salp_json::{JsonDocument, JsonWriteOptions, Severity};
use salp_pipeline::{LoadCx, LoadOutput, Loader, LoaderId, ModuleContent, PipelineError, Source};

pub(crate) struct LanguageLoader {
    pub name: String,
    pub language: Arc<LanguageDefinition>,
    pub format: String,
    pub cancellation: Arc<AtomicBool>,
}

impl Loader for LanguageLoader {
    fn id(&self) -> LoaderId {
        LoaderId::new(self.name.clone())
    }

    fn load(&self, cx: &mut LoadCx, input: &Source) -> Result<LoadOutput, PipelineError> {
        let path = &input.path;
        let source: Arc<str> = std::str::from_utf8(&input.bytes)
            .map_err(|_| PipelineError::other(format!("{path}: the file is not UTF-8")))?
            .into();
        let projection = match self
            .language
            .module
            .project(Arc::clone(&source), Some(&self.cancellation))
        {
            Ok(projection) => projection,
            Err(ExtensionError::Cancelled) => return Err(PipelineError::Cancelled),
            Err(error) => return Err(PipelineError::other(format!("{path}: {error}"))),
        };
        let duplicate = projection.document.issues().first().map(|issue| issue.span);
        let problem = projection
            .issues
            .iter()
            .find(|issue| issue.severity == Severity::Error)
            .map(|issue| (issue.message.as_str(), issue.span))
            .or(duplicate.map(|span| ("duplicate key", span)));
        if let Some((message, span)) = problem {
            let line = source[..span.start as usize].matches('\n').count() + 1;
            return Err(PipelineError::other(format!(
                "{path} line {line}: {message}"
            )));
        }
        let mut transformers =
            crate::plugins::parse_transformer_headers(path, &projection.transformers)?;
        if let Some((header, region)) =
            salp_json::TransformerComment::from_lines(&source, &projection.transformer_header)
        {
            let statements = region.parse(&header).map_err(|error| {
                PipelineError::Diagnostic(Box::new(error.into_diagnostic(path.as_str(), &source)))
            })?;
            transformers.extend(
                statements
                    .iter()
                    .map(salp_pipeline::AppliedTransformer::from_statement),
            );
        }
        // The `options.transformers` convention, after the file's own.
        salp_pipeline::add_option_transformers(&mut transformers, cx.options())?;
        // The projected document's spans address the authored source; the
        // build reads and writes JSON text.
        let json = projection.document.root().map_or_else(
            || "null".to_owned(),
            |root| root.to_json_string(JsonWriteOptions::default()),
        );
        Ok(LoadOutput {
            content: ModuleContent::Document {
                document: Arc::new(JsonDocument::parse(json)),
                passthrough: false,
            },
            transformers,
            output_path: Utf8PathBuf::from(self.language.output_path(path.as_str())),
            passthrough: false,
            omit: false,
            children: vec![],
            virtual_files: vec![],
            format: Some(self.format.clone()),
            generator_profile: None,
        })
    }
}
