//! Focused project computations shared by editor and service consumers.

use crate::features::Symbol;
use crate::short_names::ShortNameQuery;
use crate::{analysis::Analysis, documents::Language, transformer::TransformerInfo};
use salp_editor_types::SchemaReferencePlace;
use salp_json::{TextRange, TransformerArgument, TransformerComment as ParsedTransformerComment};
use std::ops::Range;

/// Parsed source directives retain byte spans; adapters choose their position encoding.
#[derive(Debug, Clone)]
pub struct SourceTransformerComment {
    pub source: salp_revision::Revision,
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

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ReferenceKind {
    Typed,
    Function,
    Translation,
    Text,
    Unavailable,
}

#[derive(Debug)]
pub struct ProvenanceReferences {
    pub symbol: Option<String>,
    pub kind: ReferenceKind,
    pub total: usize,
    /// Project path, range and whether the hit is semantic.
    pub locations: Vec<(String, lsp_types::Range, bool)>,
}

impl Analysis {
    /// Read current project sources without opening a duplicate document.
    pub fn provenance_references(
        &self,
        uri: &str,
        position: (u32, u32),
        allow_text_fallback: bool,
        page: Range<usize>,
    ) -> ProvenanceReferences {
        let position = lsp_types::Position::new(position.0, position.1);
        let unavailable = || ProvenanceReferences {
            symbol: None,
            kind: ReferenceKind::Unavailable,
            total: 0,
            locations: Vec::new(),
        };
        let closed;
        let document = if let Some(document) = self.document(uri) {
            document.ensure_analysis_with_db(&self.bedrock, Some(&self.db), self.source_file(uri));
            document
        } else {
            let Some(file) = self.project_source_file(uri) else {
                return unavailable();
            };
            closed = self.new_document(
                uri,
                String::new(),
                0,
                file.revision(&self.db).clone(),
                None,
                Some(crate::documents::DocumentInput {
                    file,
                    workspace: self.project_input(uri),
                }),
            );
            closed.ensure_analysis_with_db(&self.bedrock, Some(&self.db), Some(file));
            &closed
        };
        let offset = document
            .effective_snapshot()
            .position_to_offset(&document.text, position);
        if document
            .effective_snapshot()
            .line_index
            .position(&document.text, offset)
            != position
        {
            return unavailable();
        }
        let Some(symbol) = self.symbol_at(document, offset) else {
            return unavailable();
        };
        let typed_fallback = matches!(symbol, Symbol::Typed { .. });
        let (value, kind, locations) = match symbol {
            Symbol::MolangArgument { symbol, .. } => {
                let locations = self.molang_argument_references(uri, &symbol, true);
                (symbol.name, ReferenceKind::Typed, locations)
            }
            Symbol::Function { name, .. } => {
                let index = self.function_workspace_index_for(uri);
                let wanted = salp_mcfunction::normalize_function_name(&name);
                let mut sites = Vec::new();
                if let Some(index) = &index {
                    sites.extend(
                        index
                            .references(&wanted)
                            .iter()
                            .map(|site| (site.path.as_ref(), site.range)),
                    );
                    if let Some(definition) = index.definition(&wanted) {
                        sites.push((&definition.path, definition.range));
                    }
                }
                sites.sort_unstable_by_key(|(path, range)| (*path, range.start, range.end));
                sites.dedup();
                return ProvenanceReferences {
                    symbol: Some(name),
                    kind: ReferenceKind::Function,
                    total: sites.len(),
                    locations: sites
                        .into_iter()
                        .take(page.end)
                        .skip(page.start)
                        .map(|(path, range)| (path.to_owned(), range, true))
                        .collect(),
                };
            }
            Symbol::Translation { key, .. } => {
                let locations = self.translation_reference_locations(uri, &key);
                (key, ReferenceKind::Translation, locations)
            }
            Symbol::Typed { symbol, .. } if !allow_text_fallback => {
                return self.typed_page(uri, symbol, page);
            }
            Symbol::Typed { symbol, .. } => {
                let locations = self.typed_reference_locations(uri, &symbol, true);
                (symbol.value, ReferenceKind::Typed, locations)
            }
            Symbol::MolangVariable {
                name,
                pointer,
                owning,
                ..
            } => {
                let locations = self.molang_variable_locations(
                    uri,
                    &pointer,
                    &name,
                    owning,
                    crate::molang_variables::Accesses::All,
                );
                (name, ReferenceKind::Typed, locations)
            }
            Symbol::ShortName {
                kind,
                name,
                controller,
                ..
            } => {
                let locations = self
                    .short_name_locations(uri, kind, &name, controller, ShortNameQuery::All)
                    .unwrap_or_default();
                (name, ReferenceKind::Typed, locations)
            }
            Symbol::Word { word, .. } => {
                let locations = if allow_text_fallback {
                    self.find_word_locations(uri, &word)
                } else {
                    Vec::new()
                };
                (word, ReferenceKind::Text, locations)
            }
        };
        let Some(root) = self.workspace_root_uri() else {
            return unavailable();
        };
        let mut sites = locations
            .into_iter()
            .filter_map(|location| {
                let path = crate::relative_path_from_workspace_uri(&root, location.uri.as_str())?;
                let semantic = kind != ReferenceKind::Text
                    && (!typed_fallback
                        || Language::detect(location.uri.as_str(), "") == Language::Json);
                Some((path, location.range, semantic))
            })
            .collect::<Vec<_>>();
        sites
            .sort_unstable_by(|(a, x, _), (b, y, _)| (a, x.start, x.end).cmp(&(b, y.start, y.end)));
        sites.dedup();
        ProvenanceReferences {
            symbol: Some(value),
            kind,
            total: sites.len(),
            locations: sites.into_iter().take(page.end).skip(page.start).collect(),
        }
    }

    /// The total excludes generated or edited names without a source range.
    /// Only files on this page need a line index and UTF-16 positions.
    fn typed_page(
        &self,
        uri: &str,
        symbol: salp_bedrock::TypedSymbol,
        page: Range<usize>,
    ) -> ProvenanceReferences {
        let mut total = 0;
        let mut locations = Vec::new();
        if let Some(index) = self.project_index_handle(uri) {
            let mut sites = index.typed_sites(&symbol, true).into_iter().peekable();
            let mut ranges = Vec::new();
            while let Some(&(path, _)) = sites.peek() {
                let json = self.indexed_json(path);
                ranges.clear();
                while let Some((_, pointer)) = sites.next_if(|(file, _)| *file == path) {
                    if let Some(range) = json
                        .as_ref()
                        .and_then(|json| json.place_of(pointer, &symbol.value))
                    {
                        ranges.push(range);
                    }
                }
                let Some(json) = json else { continue };
                ranges.sort_unstable_by_key(|range| (range.start, range.end));
                ranges.dedup();
                let start = page.start.saturating_sub(total);
                let end = page.end.saturating_sub(total).min(ranges.len());
                total += ranges.len();
                if start < end {
                    let lines = salp_text::LineIndex::new(&json.source);
                    locations.extend(ranges.drain(start..end).map(|range| {
                        (
                            path.to_owned(),
                            lines.byte_range_to_lsp(&json.source, range),
                            true,
                        )
                    }));
                }
            }
        }
        ProvenanceReferences {
            symbol: Some(symbol.value),
            kind: ReferenceKind::Typed,
            total,
            locations,
        }
    }

    /// Schema-backed editor models, omitting shapes the client already has.
    pub fn json_editor_models(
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
fn transformer_comment(source: &salp_revision::Revision) -> Option<SourceTransformerComment> {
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
