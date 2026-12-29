//! Definitions, references and rename over one [`Symbol`] resolution.

use std::collections::{BTreeMap, HashMap};

use lsp_types::{
    DocumentChangeOperation, DocumentChanges, GotoDefinitionParams, GotoDefinitionResponse,
    Location, OptionalVersionedTextDocumentIdentifier, PrepareRenameResponse, ReferenceParams,
    RenameFile, RenameFileOptions, RenameParams, ResourceOp, TextDocumentEdit,
    TextDocumentPositionParams, TextEdit, Uri, WorkspaceEdit,
};

use crate::analysis::Analysis;
use crate::documents::{byte_range_with_index, word_at, word_ranges_with_index, Document};
use crate::features::{features, Symbol};
use crate::short_names::ShortNameQuery;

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
    /// False marks a textual heuristic, never a typed semantic edge.
    pub locations: Vec<(Location, bool)>,
}

/// These edits replace the contents of quoted JSON strings verbatim.
pub(crate) fn requires_json_escape(c: char) -> bool {
    c.is_control() || matches!(c, '"' | '\\')
}

impl Analysis {
    /// What navigation acts on at `offset`: the language's own symbol, then
    /// what the document itself stands for, then a plain word.
    pub(crate) fn symbol_at(&self, document: &Document, offset: usize) -> Option<Symbol> {
        let features = features(document.language);
        if document.language == crate::Language::Lang {
            return features.symbol_at(self, document, offset);
        }
        features
            .symbol_at(self, document, offset)
            .or_else(|| features.fallback_symbol(self, document, offset))
            .or_else(|| {
                let (word, range) = word_at(&document.text, offset)?;
                crate::documents::word_starts_at(
                    document.language,
                    document.text.as_bytes(),
                    range.start,
                )
                .then_some(Symbol::Word { word, range })
            })
    }

    pub(crate) fn document_and_offset(
        &self,
        uri: &str,
        position: lsp_types::Position,
    ) -> Option<(&Document, usize)> {
        let document = self.document(uri)?;
        let offset = document
            .effective_snapshot()
            .position_to_offset(&document.text, position);
        Some((document, offset))
    }

    pub fn definition(&self, params: GotoDefinitionParams) -> Option<GotoDefinitionResponse> {
        let position = params.text_document_position_params;
        let uri = position.text_document.uri.as_str();
        let (document, offset) = self.document_and_offset(uri, position.position)?;
        match self.symbol_at(document, offset)? {
            Symbol::Function { name, .. } => {
                return self
                    .mcfunction_definition_location(uri, &name)
                    .map(GotoDefinitionResponse::Scalar);
            }
            Symbol::Translation { key, .. } => {
                let locations = self.translation_locations(uri, &key);
                if !locations.is_empty() {
                    return Some(GotoDefinitionResponse::Array(locations));
                }
                if self
                    .project_index_handle(uri)
                    .is_some_and(|index| !index.translation_matches(&key).is_empty())
                {
                    return None;
                }
            }
            Symbol::MolangArgument { symbol, .. } => {
                return Some(GotoDefinitionResponse::Array(
                    self.molang_argument_definitions(&symbol),
                ))
            }
            // A variable's definitions are the expressions that write it.
            Symbol::MolangVariable {
                name,
                pointer,
                owning,
                ..
            } => {
                return Some(GotoDefinitionResponse::Array(
                    self.molang_variable_locations(
                        uri,
                        &pointer,
                        &name,
                        owning,
                        crate::molang_variables::Accesses::Writes,
                    ),
                ))
            }
            // A short name's definition is the description key declaring it.
            Symbol::ShortName {
                kind,
                name,
                controller,
                ..
            } => {
                let locations = self.short_name_locations(
                    uri,
                    kind,
                    &name,
                    controller,
                    ShortNameQuery::Definitions,
                )?;
                return Some(GotoDefinitionResponse::Array(locations));
            }
            Symbol::Typed { .. } | Symbol::Word { .. } => {}
        }
        if let Some(locations) = features(document.language).definition(self, document, offset) {
            return Some(GotoDefinitionResponse::Array(locations));
        }
        let (word, _) = word_at(&document.text, offset)?;
        self.find_word_locations(uri, &word)
            .into_iter()
            .next()
            .map(GotoDefinitionResponse::Scalar)
    }

    pub fn references(&self, params: ReferenceParams) -> Vec<Location> {
        let position = params.text_document_position;
        let uri = position.text_document.uri.as_str();
        let Some((document, offset)) = self.document_and_offset(uri, position.position) else {
            return Vec::new();
        };
        let word = match self.symbol_at(document, offset) {
            Some(Symbol::Function { name, .. }) => {
                let mut locations = self.mcfunction_reference_locations(uri, &name);
                if params.context.include_declaration {
                    if let Some(definition) = self.mcfunction_definition_location(uri, &name) {
                        if !locations.contains(&definition) {
                            locations.push(definition);
                        }
                    }
                }
                return locations;
            }
            Some(Symbol::Translation { key, .. }) => {
                let locations = self.translation_reference_locations(uri, &key);
                if !locations.is_empty() {
                    return locations
                        .into_iter()
                        .filter(|location| {
                            params.context.include_declaration
                                || crate::Language::detect(location.uri.as_str(), "")
                                    != crate::Language::Lang
                        })
                        .collect();
                }
                if self
                    .project_index_handle(uri)
                    .is_some_and(|index| !index.translation_matches(&key).is_empty())
                {
                    return Vec::new();
                }
                word_at(&document.text, offset).map(|(word, _)| word)
            }
            Some(Symbol::MolangArgument { symbol, .. }) => {
                return self.molang_argument_references(
                    uri,
                    &symbol,
                    params.context.include_declaration,
                )
            }
            Some(Symbol::Typed { symbol, .. }) => {
                return self.typed_reference_locations(
                    uri,
                    &symbol,
                    params.context.include_declaration,
                );
            }
            Some(Symbol::ShortName {
                kind,
                name,
                controller,
                ..
            }) => {
                return self
                    .short_name_locations(
                        uri,
                        kind,
                        &name,
                        controller,
                        if params.context.include_declaration {
                            ShortNameQuery::All
                        } else {
                            ShortNameQuery::Uses
                        },
                    )
                    .unwrap_or_default();
            }
            Some(Symbol::MolangVariable {
                name,
                pointer,
                owning,
                ..
            }) => {
                let accesses = if params.context.include_declaration {
                    crate::molang_variables::Accesses::All
                } else {
                    crate::molang_variables::Accesses::Reads
                };
                return self.molang_variable_locations(uri, &pointer, &name, owning, accesses);
            }
            Some(Symbol::Word { word, .. }) => Some(word),
            None => None,
        };
        word.map(|word| self.find_word_locations(uri, &word))
            .unwrap_or_default()
    }

    /// Read current project sources without opening a duplicate document.
    pub fn provenance_references(
        &self,
        uri: &str,
        position: (u32, u32),
        allow_text_fallback: bool,
    ) -> ProvenanceReferences {
        let position = lsp_types::Position::new(position.0, position.1);
        let unavailable = || ProvenanceReferences {
            symbol: None,
            kind: ReferenceKind::Unavailable,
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
                std::sync::Arc::clone(file.content(&self.db)),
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
        let (value, kind, locations) = match symbol {
            Symbol::MolangArgument { symbol, .. } => {
                let locations = self
                    .molang_argument_references(uri, &symbol, true)
                    .into_iter()
                    .map(|location| (location, true))
                    .collect();
                (symbol.name, ReferenceKind::Typed, locations)
            }
            Symbol::Function { name, .. } => {
                let mut locations = self.mcfunction_reference_locations(uri, &name);
                if let Some(definition) = self.mcfunction_definition_location(uri, &name) {
                    if !locations.contains(&definition) {
                        locations.push(definition)
                    }
                }
                (
                    name,
                    ReferenceKind::Function,
                    locations
                        .into_iter()
                        .map(|location| (location, true))
                        .collect(),
                )
            }
            Symbol::Translation { key, .. } => {
                let locations = self
                    .translation_reference_locations(uri, &key)
                    .into_iter()
                    .map(|location| (location, true))
                    .collect();
                (key, ReferenceKind::Translation, locations)
            }
            Symbol::Typed { symbol, .. } => {
                let locations = self
                    .typed_reference_locations(uri, &symbol, true)
                    .into_iter()
                    .filter_map(|location| {
                        let semantic = crate::Language::detect(location.uri.as_str(), "")
                            == crate::Language::Json;
                        (semantic || allow_text_fallback).then_some((location, semantic))
                    })
                    .collect();
                (symbol.value, ReferenceKind::Typed, locations)
            }
            Symbol::MolangVariable {
                name,
                pointer,
                owning,
                ..
            } => {
                let locations = self
                    .molang_variable_locations(
                        uri,
                        &pointer,
                        &name,
                        owning,
                        crate::molang_variables::Accesses::All,
                    )
                    .into_iter()
                    .map(|location| (location, true))
                    .collect();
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
                    .unwrap_or_default()
                    .into_iter()
                    .map(|location| (location, true))
                    .collect();
                (name, ReferenceKind::Typed, locations)
            }
            Symbol::Word { word, .. } => {
                let locations = if allow_text_fallback {
                    self.find_word_locations(uri, &word)
                        .into_iter()
                        .map(|location| (location, false))
                        .collect()
                } else {
                    Vec::new()
                };
                (word, ReferenceKind::Text, locations)
            }
        };
        ProvenanceReferences {
            symbol: Some(value),
            kind,
            locations,
        }
    }

    pub fn prepare_rename(
        &self,
        params: TextDocumentPositionParams,
    ) -> Option<PrepareRenameResponse> {
        let (document, offset) =
            self.document_and_offset(params.text_document.uri.as_str(), params.position)?;
        let range = match self.symbol_at(document, offset)? {
            Symbol::Function { range, .. } => range?,
            Symbol::MolangArgument { symbol, range } => {
                if !self.molang_argument_can_rename(&symbol, &symbol.name) {
                    return None;
                }
                range
            }
            Symbol::MolangVariable {
                name,
                context,
                range,
                ..
            } => {
                if crate::molang_variables::is_engine(&name, Some(&context)) {
                    return None;
                }
                range
            }
            Symbol::Translation { range, .. }
            | Symbol::Typed { range, .. }
            | Symbol::ShortName { range, .. } => range,
            Symbol::Word { range, .. } => {
                if !features(document.language).renames_word_at(document, offset) {
                    return None;
                }
                range
            }
        };
        let line_index = &document.effective_snapshot().line_index;
        Some(PrepareRenameResponse::Range(byte_range_with_index(
            &document.text,
            range,
            line_index,
        )))
    }

    pub fn rename(&self, params: RenameParams) -> Option<WorkspaceEdit> {
        let position = params.text_document_position;
        let uri = position.text_document.uri.as_str();
        let (document, offset) = self.document_and_offset(uri, position.position)?;
        self.rename_document_symbol(document, offset, &params.new_name, true)
    }

    pub(crate) fn rename_document_symbol(
        &self,
        document: &Document,
        offset: usize,
        new_name: &str,
        allow_text_fallback: bool,
    ) -> Option<WorkspaceEdit> {
        let uri = document.uri.as_str();
        let symbol = self.symbol_at(document, offset)?;
        if matches!(symbol, Symbol::Word { .. })
            && (!allow_text_fallback
                || !features(document.language).renames_word_at(document, offset))
        {
            return None;
        }
        if matches!(symbol, Symbol::Translation { .. } | Symbol::Typed { .. })
            && new_name.chars().any(requires_json_escape)
        {
            return None;
        }
        if matches!(symbol, Symbol::Translation { .. }) && !crate::lang::writable_key(new_name) {
            return None;
        }
        let locations = match symbol {
            Symbol::MolangArgument { symbol, .. } => {
                if !self.molang_argument_can_rename(&symbol, new_name) {
                    return None;
                }
                self.molang_argument_rename_references(uri, &symbol, new_name)?
            }
            Symbol::Function { name, .. } => return self.rename_function(uri, &name, new_name),
            Symbol::Translation { key, .. } => {
                if key != new_name && !self.translation_matches(uri, new_name).is_empty() {
                    return None;
                }
                self.translation_reference_locations(uri, &key)
            }
            Symbol::Typed { symbol, .. } => {
                let target = salp_bedrock::TypedSymbol {
                    group: symbol.group,
                    value: new_name.to_owned(),
                };
                if symbol.value != new_name
                    && self
                        .project_index_handle(uri)
                        .is_some_and(|index| !index.typed_occurrences(&target).is_empty())
                {
                    return None;
                }
                self.typed_edit_locations(uri, &symbol)?
                    .into_iter()
                    .filter(|location| {
                        allow_text_fallback
                            || crate::Language::detect(location.uri.as_str(), "")
                                == crate::Language::Json
                    })
                    .collect()
            }
            Symbol::MolangVariable {
                name,
                pointer,
                owning,
                context,
                ..
            } => {
                // A name another variable has would merge the two; the
                // engine's variables keep their names.
                let renamed = new_name.to_ascii_lowercase();
                if !crate::molang_variables::is_variable_name(new_name)
                    || crate::molang_variables::is_engine(&name, Some(&context))
                    || crate::molang_variables::is_engine(&renamed, Some(&context))
                {
                    return None;
                }
                self.molang_variable_rename_locations(uri, &pointer, &name, owning, &renamed)?
            }
            Symbol::ShortName {
                kind,
                name,
                controller,
                ..
            } => {
                if !crate::short_names::is_short_name(new_name) {
                    return None;
                }
                self.short_name_locations(
                    uri,
                    kind,
                    &name,
                    controller,
                    ShortNameQuery::Rename(new_name),
                )?
            }
            Symbol::Word { word, .. } => {
                let locations = self.find_word_locations(uri, &word);
                if new_name.chars().any(requires_json_escape)
                    && locations.iter().any(|location| {
                        let target = location.uri.as_str();
                        self.document(target)
                            .map_or_else(|| crate::Language::detect(target, ""), |doc| doc.language)
                            == crate::Language::Json
                    })
                {
                    return None;
                }
                locations
            }
        };
        Some(text_edits(locations, new_name))
    }

    /// Rename a function everywhere it is called and move its file.
    fn rename_function(
        &self,
        uri: &str,
        function_name: &str,
        new_name: &str,
    ) -> Option<WorkspaceEdit> {
        // A newly opened caller can resolve the callee before its own calls
        // are published. Moving the file then would leave those calls stale.
        if self
            .project
            .as_ref()
            .is_some_and(|project| project.has_pending_membership())
        {
            return None;
        }
        let new_name = salp_mcfunction::function_name_for_rename(new_name)?;
        let mut edits_by_uri = BTreeMap::<String, Vec<TextEdit>>::new();
        for location in self.mcfunction_reference_locations(uri, function_name) {
            edits_by_uri
                .entry(location.uri.to_string())
                .or_default()
                .push(TextEdit::new(location.range, new_name.clone()));
        }
        let Some(definition) = self.function_workspace_index_for(uri).and_then(|index| {
            index
                .definition(&salp_mcfunction::normalize_function_name(function_name))
                .cloned()
        }) else {
            // lsp_types::WorkspaceEdit::changes keys are Uri (interior mutability).
            #[allow(clippy::mutable_key_type)]
            let changes = edits_by_uri
                .into_iter()
                .filter_map(|(uri, edits)| uri.parse::<Uri>().ok().map(|uri| (uri, edits)))
                .collect();
            return Some(WorkspaceEdit {
                changes: Some(changes),
                ..Default::default()
            });
        };
        let old_uri = self
            .project_file_uri(&definition.path)
            .and_then(|uri| uri.parse::<Uri>().ok())?;
        let new_path = salp_mcfunction::function_path_from_name(&definition.path, &new_name)?;
        let new_uri = self
            .project_file_uri(&new_path)
            .and_then(|uri| uri.parse::<Uri>().ok())?;
        if old_uri == new_uri {
            return Some(WorkspaceEdit {
                changes: Some(HashMap::new()),
                ..Default::default()
            });
        }
        if self.project_source_file(new_uri.as_str()).is_some() {
            return None;
        }
        let mut operations = edits_by_uri
            .into_iter()
            .filter_map(|(uri, edits)| {
                Some(DocumentChangeOperation::Edit(TextDocumentEdit {
                    text_document: OptionalVersionedTextDocumentIdentifier {
                        uri: uri.parse().ok()?,
                        version: None,
                    },
                    edits: edits.into_iter().map(lsp_types::OneOf::Left).collect(),
                }))
            })
            .collect::<Vec<_>>();
        operations.push(DocumentChangeOperation::Op(ResourceOp::Rename(
            RenameFile {
                old_uri,
                new_uri,
                options: Some(RenameFileOptions {
                    overwrite: Some(false),
                    ignore_if_exists: Some(false),
                }),
                annotation_id: None,
            },
        )));
        Some(WorkspaceEdit {
            document_changes: Some(DocumentChanges::Operations(operations)),
            ..Default::default()
        })
    }

    fn translation_locations(&self, uri: &str, key: &str) -> Vec<Location> {
        self.translation_matches(uri, key)
            .into_iter()
            .filter_map(|(target_uri, _, _, range)| {
                Some(Location::new(target_uri.parse().ok()?, range))
            })
            .collect()
    }

    pub(crate) fn mcfunction_definition_location(
        &self,
        scope_uri: &str,
        function_name: &str,
    ) -> Option<Location> {
        let wanted = salp_mcfunction::normalize_function_name(function_name);
        let index = self.function_workspace_index_for(scope_uri)?;
        let definition = index.definition(&wanted)?;
        let target_uri = self
            .project_file_uri(&definition.path)?
            .parse::<Uri>()
            .ok()?;
        Some(Location::new(target_uri, definition.range))
    }

    pub(crate) fn mcfunction_name_for_uri(&self, uri: &str) -> Option<String> {
        salp_mcfunction::function_name_from_path(&self.relative_path(uri)?)
    }

    pub(crate) fn mcfunction_reference_locations(
        &self,
        scope_uri: &str,
        function_name: &str,
    ) -> Vec<Location> {
        let wanted = salp_mcfunction::normalize_function_name(function_name);
        let Some(index) = self.function_workspace_index_for(scope_uri) else {
            return Vec::new();
        };
        index
            .references(&wanted)
            .iter()
            .filter_map(|reference| {
                let target_uri = self
                    .project_file_uri(&reference.path)?
                    .parse::<Uri>()
                    .ok()?;
                Some(Location::new(target_uri, reference.range))
            })
            .collect()
    }

    /// Where a typed symbol occurs: JSON values of the same kind (declarations
    /// and references, by schema `x-salp-reference` groups), plus the same word
    /// in mcfunction, Molang and `.lang` files, where commands such as
    /// `summon demo:zombie` name it without a kind. JSON values of another
    /// kind with the same text are left alone.
    pub(crate) fn typed_reference_locations(
        &self,
        scope_uri: &str,
        symbol: &salp_bedrock::TypedSymbol,
        include_declarations: bool,
    ) -> Vec<Location> {
        self.typed_locations(scope_uri, symbol, false, include_declarations, true)
            .unwrap_or_default()
    }

    /// Typed locations for an edit: `None` when an occurrence has no authored
    /// text to edit, such as a value a plugin generated (`$loop` output) or a
    /// generated file. Renaming the rest would leave it behind, so a rename
    /// is only offered when every occurrence is authored.
    fn typed_edit_locations(
        &self,
        scope_uri: &str,
        symbol: &salp_bedrock::TypedSymbol,
    ) -> Option<Vec<Location>> {
        self.typed_locations(scope_uri, symbol, true, true, true)
    }

    pub(super) fn typed_locations(
        &self,
        scope_uri: &str,
        symbol: &salp_bedrock::TypedSymbol,
        exact: bool,
        include_declarations: bool,
        include_text_matches: bool,
    ) -> Option<Vec<Location>> {
        let mut locations = Vec::new();
        if let Some(index) = self.project_index_handle(scope_uri) {
            // Occurrences of one file are read from the parse the project
            // index keeps for it, with one line index per file.
            let mut file: Option<(
                String,
                salp_bedrock::index_queries::ParsedDocument,
                salp_text::LineIndex,
            )> = None;
            for (path, pointer) in index.typed_references(symbol, include_declarations) {
                if file.as_ref().is_none_or(|(current, ..)| *current != path) {
                    file = self.project_json(&path).map(|parsed| {
                        let lines = salp_text::LineIndex::new(parsed.source());
                        (path.clone(), parsed, lines)
                    });
                }
                let Some((_, parsed, lines)) = &file else {
                    if exact {
                        return None;
                    }
                    continue;
                };
                let Some(range) = typed_value_range(&parsed.document, &pointer, &symbol.value)
                else {
                    if exact {
                        return None;
                    }
                    continue;
                };
                let Some(uri) = self
                    .project_file_uri(&path)
                    .and_then(|uri| uri.parse::<Uri>().ok())
                else {
                    continue;
                };
                let location =
                    Location::new(uri, byte_range_with_index(parsed.source(), range, lines));
                if !locations.contains(&location) {
                    locations.push(location);
                }
            }
        }
        if !include_text_matches {
            return Some(locations);
        }
        for location in self.find_word_locations(scope_uri, &symbol.value) {
            let language = crate::documents::Language::detect(location.uri.as_str(), "");
            if language != crate::documents::Language::Json && !locations.contains(&location) {
                locations.push(location);
            }
        }
        Some(locations)
    }

    pub(crate) fn find_word_locations(&self, scope_uri: &str, word: &str) -> Vec<Location> {
        if let Some(locations) = self.project_word_locations(scope_uri, word) {
            return locations;
        }
        // Outside a project only the requesting document is searched.
        let (Some(document), Ok(url)) = (self.document(scope_uri), scope_uri.parse::<Uri>()) else {
            return Vec::new();
        };
        let snapshot = document.effective_snapshot();
        word_ranges_with_index(
            document.language,
            &document.text,
            word,
            &snapshot.line_index,
        )
        .into_iter()
        .map(|range| Location::new(url.clone(), range))
        .collect()
    }
}

/// Resolve only the exact catalog pointer, preserving encoded JSON string spans.
/// A pointer may identify a value, a keyed declaration, or a legacy geometry-key prefix.
pub(crate) fn typed_value_range(
    document: &salp_json::JsonDocument,
    pointer: &str,
    value: &str,
) -> Option<std::ops::Range<usize>> {
    let source = document.source();
    // A member's name, or an array item's or the root's literal.
    let range = document.pointer_range(pointer)?;
    let decode = |range: std::ops::Range<usize>| {
        let decoded = salp_json::decode_string_literal(source.get(range.clone())?)
            .map(std::borrow::Cow::into_owned)?;
        Some((decoded, range.start + 1..range.end - 1))
    };
    // Object pointers name the property key; its value may hold the symbol.
    let node = document.root()?.pointer(pointer)?;
    let node_span = node.span();
    if range.start != node_span.start as usize && node.as_str() == Some(value) {
        return Some(node_span.start as usize + 1..node_span.end as usize - 1);
    }
    let (key, content) = decode(range)?;
    if key == value {
        return Some(content);
    }
    // A `name:parent` key holds the symbol as its name or as its parent.
    let start = if key
        .strip_prefix(value)
        .is_some_and(|suffix| suffix.starts_with(':'))
    {
        0
    } else {
        let (name, parent) = key.split_once(':')?;
        if parent != value {
            return None;
        }
        encoded_length(source.get(content.clone())?, &key[..=name.len()])?
    };
    let content = content.start + start..content.end;
    let end = encoded_length(source.get(content.clone())?, value)?;
    Some(content.start..content.start + end)
}

/// The byte length of `prefix` as `raw`, a string literal's content, encodes
/// it: escapes and surrogate pairs keep it from being the decoded length.
pub(crate) fn encoded_length(raw: &str, prefix: &str) -> Option<usize> {
    let mut end = 0;
    let mut units = 0;
    let wanted = prefix.encode_utf16().count();
    while units < wanted {
        if raw.as_bytes().get(end) == Some(&b'\\') {
            end += if raw.as_bytes().get(end + 1) == Some(&b'u') {
                6
            } else {
                2
            };
            units += 1;
        } else {
            let ch = raw.get(end..)?.chars().next()?;
            end += ch.len_utf8();
            units += ch.len_utf16();
        }
    }
    let encoded = raw.get(..end)?;
    (salp_json::decode_string_literal(&format!("\"{encoded}\""))?.as_ref() == prefix).then_some(end)
}

fn text_edits(locations: Vec<Location>, new_text: &str) -> WorkspaceEdit {
    // lsp_types::WorkspaceEdit::changes keys are Uri (interior mutability).
    #[allow(clippy::mutable_key_type)]
    let mut changes = HashMap::<Uri, Vec<TextEdit>>::new();
    for location in locations {
        changes
            .entry(location.uri)
            .or_default()
            .push(TextEdit::new(location.range, new_text.to_owned()));
    }
    WorkspaceEdit {
        changes: Some(changes),
        ..Default::default()
    }
}

#[cfg(test)]
mod typed_location_tests {
    use super::typed_value_range;

    #[test]
    fn typed_values_use_exact_pointer_and_encoded_content_span() {
        let source =
            r#"{"note":"demo:cow",/* "demo:cow" */"identifier"/*key*/:/*value*/"demo:\u0063ow"}"#;
        let document = salp_json::JsonDocument::parse(source);
        let range = typed_value_range(&document, "/identifier", "demo:cow").unwrap();
        assert_eq!(&source[range.clone()], r#"demo:\u0063ow"#);
        assert_eq!(range.start, source.rfind(r#"demo:\u0063ow"#).unwrap());
        assert!(typed_value_range(&document, "/missing", "demo:cow").is_none());
        assert!(typed_value_range(&document, "/identifier", "demo:pig").is_none());
    }

    #[test]
    fn typed_key_declarations_use_exact_pointer_including_legacy_prefixes() {
        let source = r#"{"note":"animation.demo.walk","animations":{"animation.demo.walk":{}}}"#;
        let range = typed_value_range(
            &salp_json::JsonDocument::parse(source),
            "/animations/animation.demo.walk",
            "animation.demo.walk",
        )
        .unwrap();
        assert_eq!(range.start, source.rfind("animation.demo.walk").unwrap());
        assert_eq!(&source[range], "animation.demo.walk");
        for (value, key, encoded) in [
            ("geometry.a", "geometry.a:geometry.b", "geometry.a"),
            (
                "geometry.a",
                r#"geometry.\u0061:geometry.b"#,
                r#"geometry.\u0061"#,
            ),
            (
                "geometry.😀",
                r#"geometry.\uD83D\uDE00:geometry.b"#,
                r#"geometry.\uD83D\uDE00"#,
            ),
        ] {
            let source = format!(r#"{{"note":"geometry.a","{key}":{{}}}}"#);
            let document = salp_json::JsonDocument::parse(source.as_str());
            let range =
                typed_value_range(&document, &format!("/{value}:geometry.b"), value).unwrap();
            assert_eq!(&source[range.clone()], encoded);
            assert_eq!(range.start, source.rfind(encoded).unwrap());
        }
        // The parent half of the key, past an escaped name.
        let source = r#"{"materials":{"gl\u006fw:gh\u006fst":{}}}"#;
        let document = salp_json::JsonDocument::parse(source);
        let range = typed_value_range(&document, "/materials/glow:ghost", "ghost").unwrap();
        assert_eq!(&source[range], r#"gh\u006fst"#);
        assert!(typed_value_range(&document, "/materials/glow:ghost", "host").is_none());
    }
}
