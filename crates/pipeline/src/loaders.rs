//! Pure text loaders shared by the registry and incremental builds.

#![allow(clippy::result_large_err)] // diagnostics retain source spans by value

use std::sync::Arc;

use camino::{Utf8Path, Utf8PathBuf};
use miette::Diagnostic;
use salp_json::{
    parse_line_top_level_comment, parse_revision_comment, JsonDocument, JsonParseError,
    TransformerParseDiagnostic,
};
use salp_project_config::BuildMode;
use salp_revision::{JsonSyntax, Revision};
use thiserror::Error;

use crate::{AppliedTransformer, LoadOutput, ModuleContent};

#[derive(Debug, Error)]
pub enum BuiltinLoadError {
    #[error(transparent)]
    Utf8(#[from] std::str::Utf8Error),
    #[error(transparent)]
    Transformer(#[from] TransformerParseDiagnostic),
    #[error(transparent)]
    Json(#[from] JsonParseError),
    /// The loader's options break a convention it follows.
    #[error("{0}")]
    Options(String),
}

impl BuiltinLoadError {
    fn diagnostic(&self) -> Option<&dyn Diagnostic> {
        match self {
            Self::Transformer(error) => Some(error),
            Self::Json(error) => Some(error),
            Self::Utf8(_) | Self::Options(_) => None,
        }
    }
}

// Explicit trait dispatch avoids inherent parser `code`/`help` methods,
// whose return types are intentionally different from miette's adapter API.
impl Diagnostic for BuiltinLoadError {
    fn code(&self) -> Option<Box<dyn std::fmt::Display + '_>> {
        self.diagnostic().and_then(Diagnostic::code)
    }
    fn severity(&self) -> Option<miette::Severity> {
        self.diagnostic().and_then(Diagnostic::severity)
    }
    fn help(&self) -> Option<Box<dyn std::fmt::Display + '_>> {
        self.diagnostic().and_then(Diagnostic::help)
    }
    fn url(&self) -> Option<Box<dyn std::fmt::Display + '_>> {
        self.diagnostic().and_then(Diagnostic::url)
    }
    fn source_code(&self) -> Option<&dyn miette::SourceCode> {
        self.diagnostic().and_then(Diagnostic::source_code)
    }
    fn labels(&self) -> Option<Box<dyn Iterator<Item = miette::LabeledSpan> + '_>> {
        self.diagnostic().and_then(Diagnostic::labels)
    }
    fn related(&self) -> Option<Box<dyn Iterator<Item = &dyn Diagnostic> + '_>> {
        self.diagnostic().and_then(Diagnostic::related)
    }
    fn diagnostic_source(&self) -> Option<&dyn Diagnostic> {
        self.diagnostic().and_then(Diagnostic::diagnostic_source)
    }
}

/// The transformers a loader's `options.transformers` lists, as statements
/// such as `"@loop"` or `"@import(./base.json)"`: a convention loaders may follow
/// to apply transformers to every file they load.
pub(crate) fn option_transformers(
    options: &std::collections::BTreeMap<String, serde_json::Value>,
) -> Result<Vec<AppliedTransformer>, crate::PipelineError> {
    let Some(listed) = options.get("transformers") else {
        return Ok(Vec::new());
    };
    let statements = listed
        .as_array()
        .and_then(|items| {
            items
                .iter()
                .map(serde_json::Value::as_str)
                .collect::<Option<Vec<_>>>()
        })
        .ok_or_else(|| {
            crate::PipelineError::other(
                "loader option `transformers` must list transformer statements, such as \"@loop\"",
            )
        })?;
    if statements.is_empty() {
        return Ok(Vec::new());
    }
    let joined = statements.join(" ");
    let parsed = salp_json::parse_transformer_statements(&joined).map_err(|error| {
        crate::PipelineError::other(format!(
            "loader option `transformers` holds invalid statements `{joined}` ({})",
            error.code()
        ))
    })?;
    Ok(parsed
        .iter()
        .map(AppliedTransformer::from_statement)
        .collect())
}

/// Follow the `options.transformers` convention: add the listed transformers
/// after the file's own, where a file's own request of the same name wins.
pub fn add_option_transformers(
    transformers: &mut Vec<AppliedTransformer>,
    options: &std::collections::BTreeMap<String, serde_json::Value>,
) -> Result<(), crate::PipelineError> {
    let authored = transformers.len();
    for transformer in option_transformers(options)? {
        if !transformers[..authored]
            .iter()
            .any(|own| own.name == transformer.name)
        {
            transformers.push(transformer);
        }
    }
    Ok(())
}

/// Load a `.json`/`.jsonc` module and its leading transformer comment, then
/// add the transformers its loader's `options.transformers` lists.
///
/// Every mode rejects malformed JSON. Development builds without transformers
/// keep the authored bytes.
pub fn load_json(
    path: &Utf8Path,
    bytes: &[u8],
    mode: BuildMode,
    options: &std::collections::BTreeMap<String, serde_json::Value>,
) -> Result<LoadOutput, BuiltinLoadError> {
    let source = std::str::from_utf8(bytes)?;
    load_json_text(path, &source.into(), mode, options)
}

/// [`load_json`] over text another owner holds, which the module shares. Text
/// known to be clean is not parsed. A parse made here stays with the module when
/// its transformers or the encoder read it next.
pub fn load_json_text(
    path: &Utf8Path,
    source: &Revision,
    mode: BuildMode,
    options: &std::collections::BTreeMap<String, serde_json::Value>,
) -> Result<LoadOutput, BuiltinLoadError> {
    let stmts = parse_revision_comment(source)
        .map_err(|error| error.into_diagnostic(path.as_str(), source))?;
    let output_path = json_output_path(path);
    let document = (source.json_syntax() != JsonSyntax::Clean)
        .then(|| Arc::new(JsonDocument::parse(source.clone())));
    if let Some(error) = document
        .as_ref()
        .and_then(|document| JsonParseError::from_document(document, Some(path.as_str())))
    {
        return Err(error.into());
    }
    let mut transformers: Vec<_> = stmts
        .iter()
        .map(AppliedTransformer::from_statement)
        .collect();
    add_option_transformers(&mut transformers, options)
        .map_err(|error| BuiltinLoadError::Options(error.to_string()))?;
    // Without statements of its own, a development file keeps its authored
    // bytes unless a transformer its loader lists edits it.
    let passthrough = stmts.is_empty() && mode == BuildMode::Debug;
    let content = match document {
        Some(document) if !transformers.is_empty() || !passthrough => {
            ModuleContent::shared_document(document, passthrough)
        }
        _ => ModuleContent::Source {
            text: source.clone(),
            passthrough,
        },
    };
    Ok(LoadOutput::plain(
        content,
        transformers,
        output_path,
        passthrough,
    ))
}

/// Load a language file, preserving its source and leading transformer directives.
pub fn load_lang(path: &Utf8Path, bytes: &[u8]) -> Result<LoadOutput, BuiltinLoadError> {
    load_lang_shared(path, std::str::from_utf8(bytes)?.into())
}

/// [`load_lang`] over text another owner holds; the module shares it.
pub fn load_lang_shared(
    path: &Utf8Path,
    source: salp_revision::Revision,
) -> Result<LoadOutput, BuiltinLoadError> {
    let transformers = line_transformers(path, &source, "##")?;
    Ok(LoadOutput::plain(
        ModuleContent::shared_lang(source),
        transformers,
        path.to_owned(),
        false,
    ))
}

fn line_transformers(
    path: &Utf8Path,
    source: &salp_revision::Revision,
    marker: &str,
) -> Result<Vec<AppliedTransformer>, BuiltinLoadError> {
    let statements = source
        .read_from(0, |prefix, eof| {
            if !eof {
                let mut lines = prefix.split_inclusive('\n');
                let line = lines.find(|line| !line.starts_with(marker));
                if line.is_none_or(|line| marker.starts_with(line)) {
                    return None;
                }
            }
            Some(parse_line_top_level_comment(prefix, marker))
        })
        .expect("complete header at EOF")
        .map_err(|error| error.into_diagnostic(path.as_str(), source))?;
    Ok(statements
        .iter()
        .map(AppliedTransformer::from_statement)
        .collect())
}

/// `.jsonc` sources are emitted as `.json`; other paths are unchanged.
pub(crate) fn json_output_path(path: &Utf8Path) -> Utf8PathBuf {
    if path.extension() == Some("jsonc") {
        path.with_extension("json")
    } else {
        path.to_owned()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn repeated_option_transformers_yield_only_to_authored_requests() {
        let path = Utf8Path::new("BP/items/main.json");
        let options = [(
            "transformers".into(),
            json!(["@import(./a.json)", "@import(./b.json)"]),
        )]
        .into();
        let requests = |source: &[u8]| {
            load_json(path, source, BuildMode::Production, &options)
                .unwrap()
                .transformers
                .into_iter()
                .map(|request| {
                    assert_eq!(request.name, "import");
                    request.arguments
                })
                .collect::<Vec<_>>()
        };
        assert_eq!(requests(b"{}"), [["./a.json"], ["./b.json"]]);
        assert_eq!(
            requests(b"/** @import(./own.json) */\n{}"),
            [["./own.json"]]
        );
    }

    #[test]
    fn jsonc_is_passthrough_only_in_development_without_transformers() {
        let path = Utf8Path::new("BP/entities/pig.jsonc");
        let source = b"// a comment\n{ \"name\": \"pig\" }\n";
        let dev = load_json(path, source, BuildMode::Debug, &Default::default()).unwrap();
        assert!(dev.passthrough);
        assert_eq!(dev.output_path, Utf8PathBuf::from("BP/entities/pig.json"));
        assert!(matches!(
            dev.content,
            ModuleContent::Source {
                passthrough: true,
                ..
            }
        ));

        let release = load_json(path, source, BuildMode::Production, &Default::default()).unwrap();
        assert!(!release.passthrough);
        assert_eq!(release.content.to_json(), Some(json!({"name": "pig"})));
    }

    #[test]
    fn development_json_passthrough_rejects_malformed_json_and_keeps_bytes() {
        let path = Utf8Path::new("BP/entities/pig.json");
        assert!(load_json(path, b"{", BuildMode::Debug, &Default::default()).is_err());

        let source = b"{ \"name\":   \"pig\" }";
        let loaded = load_json(path, source, BuildMode::Debug, &Default::default()).unwrap();
        let ModuleContent::Source {
            passthrough: true, ..
        } = &loaded.content
        else {
            panic!("expected passthrough content");
        };
        assert_eq!(loaded.content.raw_bytes().as_ref(), source);
        assert_eq!(loaded.content.to_json(), Some(json!({"name": "pig"})));
    }

    #[test]
    fn a_transformed_file_keeps_the_parse_its_load_made() {
        let path = Utf8Path::new("BP/entities/pig.json");
        let source = b"/** @omit */\n{ \"name\": \"pig\" }";
        let loaded = load_json(path, source, BuildMode::Debug, &Default::default()).unwrap();
        assert!(!loaded.passthrough);
        assert_eq!(loaded.transformers[0].name, "omit");
        assert!(matches!(loaded.content, ModuleContent::Document { .. }));
        assert_eq!(loaded.content.to_json(), Some(json!({"name": "pig"})));
        let known = loaded.content.json_text().unwrap();
        let again = load_json_text(path, known, BuildMode::Debug, &Default::default()).unwrap();
        assert!(matches!(&again.content, ModuleContent::Source { text, .. } if text.same(known)));
    }

    #[test]
    fn malformed_transformer_comment_returns_diagnostic() {
        let path = Utf8Path::new("BP/entities/zombie.json");
        let source = b"/** @<omit=true>(./base.json) */\n{}\n";
        let error =
            load_json(path, source, BuildMode::Production, &Default::default()).unwrap_err();
        assert!(matches!(error, BuiltinLoadError::Transformer(_)));
        assert!(error.to_string().contains("missing identifier after '@'"));
    }

    #[test]
    fn ignore_comments_request_no_transformers() {
        let path = Utf8Path::new("BP/entities/pig.json");
        let source = b"/* salp-ignore-file a/b: hits @s */\n{ \"name\": \"pig\" }";
        let loaded = load_json(path, source, BuildMode::Debug, &Default::default()).unwrap();
        assert!(loaded.passthrough && loaded.transformers.is_empty());

        let source = b"## salp-ignore-file a/b: names @s\nkey=value\n";
        let loaded = load_lang(Utf8Path::new("RP/texts/en_US.lang"), source).unwrap();
        assert!(loaded.transformers.is_empty());
    }
}
