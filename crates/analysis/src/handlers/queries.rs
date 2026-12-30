//! Focused project computations shared by editor and service consumers.

use crate::{
    analysis::Analysis, documents::Language, transformer::TransformerInfo,
};
use salp_editor_types::SchemaReferencePlace;
use salp_json::{TextRange, TransformerArgument, TransformerComment as ParsedTransformerComment};
use serde_json::Value;
use std::{ops::Range, sync::Arc};

/// Parsed source directives retain byte spans; adapters choose their position encoding.
#[derive(Debug, Clone)]
pub struct SourceTransformerComment {
    pub source: salp_source::Revision,
    pub range: Range<usize>,
    pub error: Option<String>,
    pub statements: Vec<SourceTransformerStatement>,
}

#[derive(Debug, Clone)]
pub struct SourceTransformerStatement {
    pub name: String,
    pub arguments: Vec<String>,
    pub options: std::collections::BTreeMap<String, String>,
    /// The arguments and options as the source writes them, such as `"42"`.
    pub argument_literals: Vec<String>,
    pub option_literals: std::collections::BTreeMap<String, String>,
    pub range: Range<usize>,
}

#[derive(Debug, Clone)]
pub struct TranslationFile {
    pub uri: String,
    pub path: String,
    pub locale: String,
}

#[derive(Debug, Clone)]
pub struct TranslationMatch {
    pub uri: String,
    pub locale: String,
    pub value: String,
    pub range: lsp_types::Range,
}

impl Analysis {
    /// Schema-backed model for one pointer in the current JSON document overlay.
    pub fn json_editor_model(&self, uri: &str, pointer: &str, recursive: bool) -> Option<Value> {
        self.json_editor_models(uri, &[pointer.into()], recursive, false)
            .pop()
            .flatten()
            .map(|model| serde_json::to_value(model.as_ref()).expect("editor model serializes"))
    }

    /// Compatibility adapter for native callers; hosts schedule the typed prepared job.
    pub fn json_editor_models(
        &self,
        uri: &str,
        pointers: &[String],
        recursive: bool,
        skip_validation: bool,
    ) -> Vec<Option<Arc<crate::JsonEditorModel>>> {
        self.json_editor_models_without(uri, pointers, recursive, skip_validation, None)
            .models
    }

    /// The same without the models whose shapes a client has.
    pub fn json_editor_models_without(
        &self,
        uri: &str,
        pointers: &[String],
        recursive: bool,
        skip_validation: bool,
        known: Option<Vec<String>>,
    ) -> crate::JsonEditorModels {
        let nothing = || crate::JsonEditorModels {
            models: vec![None; pointers.len()],
            shapes: Vec::new(),
        };
        let Ok(job) =
            self.prepare_json_editor_models(uri, pointers.to_vec(), recursive, skip_validation)
        else {
            return nothing();
        };
        let mut job = job.without_known(known);
        loop {
            match job.run_next() {
                Ok(true) => {}
                Ok(false) => return job.into_answer(),
                Err(_) => return nothing(),
            }
        }
    }

    /// Every place below a pointer whose schema refers to a kind of name.
    pub fn schema_reference_places(
        &self,
        uri: &str,
        pointer: &str,
        kind: &str,
        key: &str,
    ) -> Vec<SchemaReferencePlace> {
        let workspace = self.project_input(uri);
        let Some((document, input)) = self
            .documents
            .get(uri)
            .and_then(|document| Some((document, document.input?)))
        else {
            return Vec::new();
        };
        let schema = crate::queries::active_schema(&self.db, workspace, input.file);
        crate::queries::schema_reference_places(
            &self.db,
            input.file,
            crate::queries::file_definition(&self.db, workspace, input.file),
            &document.lineage.validation_context(schema),
            pointer,
            (kind, key),
        )
    }

    pub fn json_transformer_comment(&self, uri: &str) -> Option<SourceTransformerComment> {
        self.document(uri)
            .filter(|document| document.language == Language::Json)
            .and_then(|document| transformer_comment(&document.effective_snapshot().source))
    }

    pub fn transformer_catalog(&self) -> &[TransformerInfo] {
        &self.transformers
    }

    pub fn translation_files(&self) -> Vec<TranslationFile> {
        self.project_index()
            .map(|index| {
                index
                    .language_files()
                    .into_iter()
                    .filter_map(|file| {
                        Some(TranslationFile {
                            uri: self.project_file_uri(&file.path)?,
                            path: file.path,
                            locale: file.locale,
                        })
                    })
                    .collect()
            })
            .unwrap_or_default()
    }

    pub fn lookup_translations(&self, key: &str) -> Vec<TranslationMatch> {
        self.project_index()
            .map(|index| self.translation_matches_in(&index, key))
            .unwrap_or_default()
            .into_iter()
            .map(|(uri, locale, value, range)| TranslationMatch {
                uri,
                locale,
                value,
                range,
            })
            .collect()
    }
}

fn argument_text(value: &TransformerArgument) -> String {
    match value {
        TransformerArgument::Null => "null".into(),
        TransformerArgument::Bool(value) => value.to_string(),
        TransformerArgument::Number(value) => value.to_string(),
        TransformerArgument::String(value) => value.clone(),
    }
}

/// The leading `/* … */` comment and its parsed transformer statements.
fn transformer_comment(source: &salp_source::Revision) -> Option<SourceTransformerComment> {
    let comment = ParsedTransformerComment::discover(source)?;
    let start = comment.range.start;
    let end = comment.range.end;
    let syntax = comment.parse_recovering(source);
    let statements = syntax.statements;
    let error = syntax.errors.first().map(ToString::to_string);
    Some(SourceTransformerComment {
        source: source.clone(),
        range: start..end,
        error,
        statements: statements
            .into_iter()
            .filter_map(|statement| {
                let range = statement.range?;
                let literal = |range: &TextRange| source[range.range()].trim().to_owned();
                Some(SourceTransformerStatement {
                    argument_literals: statement.argument_ranges.iter().map(literal).collect(),
                    option_literals: statement
                        .option_ranges
                        .iter()
                        .map(|(name, (_, value))| (name.clone(), literal(value)))
                        .collect(),
                    name: statement.identifier,
                    arguments: statement.arguments.iter().map(argument_text).collect(),
                    options: statement
                        .options
                        .iter()
                        .map(|(name, value)| (name.clone(), argument_text(value)))
                        .collect(),
                    range: range.range(),
                })
            })
            .collect(),
    })
}
