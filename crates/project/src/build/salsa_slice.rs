//! Host bridge to retained source queries.

use crate::queries::{loaded_module, module_content_to_pipeline, LoaderOptions, SourceCapture};
use salp_pipeline::LoadOutput;
use salp_project_config::{builtins::BuiltinLoader, BuildMode};
use salp_source::SourceFile;

/// The memoized load of one input, authored or generated.
pub(crate) fn query_file(
    capture: &SourceCapture,
    file: SourceFile,
    loader: BuiltinLoader,
    mode: BuildMode,
    options: LoaderOptions,
) -> Result<LoadOutput, crate::queries::BuildQueryError> {
    let loaded = loaded_module(capture.db(), file, loader, mode, options)
        .as_ref()
        .map_err(Clone::clone)?;
    let mut output = LoadOutput::plain(
        module_content_to_pipeline(&loaded.content),
        loaded.transformers.to_vec(),
        loaded.output_path.clone().into(),
        loaded.passthrough,
    );
    output.omit = loaded.omit;
    Ok(output)
}
