//! LSP projections over shared, presentation-independent command analysis.
pub use salp_language_analysis::features::*;

use lsp_types::{DocumentSymbol, FoldingRange, FoldingRangeKind, Position, Range, SymbolKind};
use salp_fs::normalize_slashes;
use salp_text::LineIndex;
use std::sync::Arc;

/// Convert cached source spans at the language-service boundary.
pub trait McfunctionPresentation {
    fn document_symbols(&self, source: &str) -> Vec<DocumentSymbol>;
    fn document_symbols_with_positions<F>(&self, position: F) -> Vec<DocumentSymbol>
    where
        F: FnMut(usize) -> Position;
    fn folding_ranges(&self) -> Vec<FoldingRange>;
}

impl McfunctionPresentation for CommandDocument {
    fn document_symbols(&self, source: &str) -> Vec<DocumentSymbol> {
        let positions = LineIndex::new(source);
        self.document_symbols_with_positions(|offset| positions.position(source, offset))
    }

    #[allow(deprecated)]
    fn document_symbols_with_positions<F>(&self, mut position: F) -> Vec<DocumentSymbol>
    where
        F: FnMut(usize) -> Position,
    {
        self.symbol_spans()
            .iter()
            .map(|symbol| DocumentSymbol {
                name: self.source()[symbol.selection_range.clone()].to_owned(),
                detail: Some("mcfunction command".into()),
                kind: SymbolKind::FUNCTION,
                tags: None,
                deprecated: None,
                range: Range::new(
                    position(symbol.command_range.start),
                    position(symbol.command_range.end),
                ),
                selection_range: Range::new(
                    position(symbol.selection_range.start),
                    position(symbol.selection_range.end),
                ),
                children: None,
            })
            .collect()
    }

    fn folding_ranges(&self) -> Vec<FoldingRange> {
        self.comment_blocks()
            .iter()
            .map(|block| FoldingRange {
                start_line: block.start_line,
                start_character: None,
                end_line: block.end_line,
                end_character: None,
                kind: Some(FoldingRangeKind::Comment),
                collapsed_text: None,
            })
            .collect()
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct FunctionDefinition {
    pub name: Arc<str>,
    pub path: Arc<str>,
    pub range: Range,
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct IndexedFunctionReference {
    pub name: Arc<str>,
    pub path: Arc<str>,
    pub range: Range,
}

/// Immutable function names, paths, and reference ranges. Salsa memoizes each
/// file's extraction and combines those results for workspace navigation.
#[derive(Debug, Clone, Default, PartialEq, Eq, Hash)]
pub struct FunctionWorkspaceIndex {
    definitions: Vec<FunctionDefinition>,
    references: Vec<IndexedFunctionReference>,
    files: Vec<Arc<str>>,
}

impl FunctionWorkspaceIndex {
    /// Combine the same shared names and paths as the per-file indexes.
    pub fn from_indices<'a>(indices: impl IntoIterator<Item = &'a Self>) -> Self {
        let mut result = Self::default();
        for index in indices {
            result.definitions.extend_from_slice(&index.definitions);
            result.references.extend_from_slice(&index.references);
            result.files.extend_from_slice(&index.files);
        }
        result.finish()
    }

    fn finish(mut self) -> Self {
        // Stable order selects the first definition in workspace order and
        // keeps equal-name uses in their original file and source order.
        self.definitions.sort_by(|a, b| a.name.cmp(&b.name));
        self.definitions.dedup_by(|a, b| a.name == b.name);
        self.references.sort_by(|a, b| a.name.cmp(&b.name));
        self.files.sort_unstable();
        self.files.dedup();
        self
    }

    pub fn from_files<'a, I>(files: I) -> Self
    where
        I: IntoIterator<Item = (&'a str, &'a str)>,
    {
        let mut index = Self::default();
        for (raw_path, source) in files {
            index.add_file(raw_path, source);
        }
        index.finish()
    }

    /// Extract one file while constructing an immutable result.
    fn add_file(&mut self, raw_path: &str, source: &str) {
        let path = normalize_slashes(raw_path);
        if !is_function_path(&path) {
            return;
        }
        let document = CommandDocument::new(source);
        self.add_document(&path, source, &document);
    }

    pub fn from_document(path: &str, source: &str, document: &CommandDocument) -> Self {
        let mut index = Self::default();
        if is_function_path(path) {
            index.add_document(&normalize_slashes(path), source, document);
        }
        index.finish()
    }

    fn add_document(&mut self, path: &str, source: &str, document: &CommandDocument) {
        let path: Arc<str> = Arc::from(path);
        let positions = LineIndex::new(source);

        if let Some(name) = function_name_from_path(&path) {
            let range = document
                .symbol_spans()
                .first()
                .map(|symbol| {
                    Range::new(
                        positions.position(source, symbol.selection_range.start),
                        positions.position(source, symbol.selection_range.end),
                    )
                })
                .unwrap_or_else(|| Range::new(Position::new(0, 0), Position::new(0, 0)));
            self.definitions.push(FunctionDefinition {
                name: name.into(),
                path: Arc::clone(&path),
                range,
            });
        }

        self.references
            .reserve(document.function_references().len());
        for reference in document.function_references() {
            let indexed_reference = IndexedFunctionReference {
                name: Arc::clone(&reference.name),
                path: Arc::clone(&path),
                range: Range::new(
                    positions.position(source, reference.range.start),
                    positions.position(source, reference.range.end),
                ),
            };
            self.references.push(indexed_reference);
        }
        self.files.push(path);
    }

    /// The definition each function name resolves to.
    pub fn definitions(&self) -> impl Iterator<Item = &FunctionDefinition> {
        self.definitions.iter()
    }

    pub fn definition(&self, name: &str) -> Option<&FunctionDefinition> {
        self.definitions
            .binary_search_by(|row| row.name.as_ref().cmp(name))
            .ok()
            .map(|slot| &self.definitions[slot])
    }

    pub fn references(&self, name: &str) -> &[IndexedFunctionReference] {
        let start = self
            .references
            .partition_point(|row| row.name.as_ref() < name);
        let tail = &self.references[start..];
        &tail[..tail.partition_point(|row| row.name.as_ref() == name)]
    }

    pub fn file_count(&self) -> usize {
        self.files.len()
    }
}

pub fn folding_ranges(source: &str) -> Vec<FoldingRange> {
    CommandDocument::new(source).folding_ranges()
}
pub fn document_symbols(source: &str) -> Vec<DocumentSymbol> {
    CommandDocument::new(source).document_symbols(source)
}
pub fn byte_range_to_lsp(source: &str, range: std::ops::Range<usize>) -> Range {
    LineIndex::new(source).byte_range_to_lsp(source, range)
}

#[cfg(test)]
mod tests {
    use super::*;
    use lsp_types::Position;
    #[test]
    fn indexes_function_references_without_retaining_sources() {
        let index = FunctionWorkspaceIndex::from_files([
            ("BP/functions/main.mcfunction", "function demo/start\n"),
            ("BP/functions/demo/start.mcfunction", "say hi\n"),
            ("BP/entities/not-a-function.json", "{}"),
        ]);
        assert_eq!(index.file_count(), 2);
        assert_eq!(
            index
                .definition("demo/start")
                .map(|definition| definition.path.as_ref()),
            Some("BP/functions/demo/start.mcfunction")
        );
        assert_eq!(index.references("demo/start").len(), 1);
    }

    #[test]
    fn tracks_and_removes_files_without_function_metadata() {
        let index = FunctionWorkspaceIndex::from_files([("BP/other/empty.mcfunction", "")]);
        assert_eq!(index.file_count(), 1);

        let index = FunctionWorkspaceIndex::from_files([]);
        assert_eq!(index.file_count(), 0);
    }

    #[test]
    fn restores_duplicate_definition_after_removing_the_winner() {
        let index = FunctionWorkspaceIndex::from_files([
            ("BP/functions/demo/start.mcfunction", "say bp\n"),
            ("RP/functions/demo/start.mcfunction", "say rp\n"),
        ]);
        assert_eq!(index.file_count(), 2);
        assert_eq!(
            index
                .definition("demo/start")
                .map(|definition| definition.path.as_ref()),
            Some("BP/functions/demo/start.mcfunction")
        );

        let index = FunctionWorkspaceIndex::from_files([(
            "RP/functions/demo/start.mcfunction",
            "say rp\n",
        )]);
        assert_eq!(index.file_count(), 1);
        assert_eq!(
            index
                .definition("demo/start")
                .map(|definition| definition.path.as_ref()),
            Some("RP/functions/demo/start.mcfunction")
        );

        let index = FunctionWorkspaceIndex::from_files([]);
        assert_eq!(index.file_count(), 0);
        assert!(index.definition("demo/start").is_none());
    }

    #[test]
    fn project_reference_ranges_preserve_utf16_positions() {
        let source = "# 😀 header\r\nexecute as @e[name=\"😀\"] run function demo/start\r\n";
        let index = FunctionWorkspaceIndex::from_files([("BP/functions/main.mcfunction", source)]);
        let reference = &index.references("demo/start")[0];
        assert_eq!(
            reference.range,
            Range::new(Position::new(1, 38), Position::new(1, 48))
        );
    }

    #[test]
    fn comment_blocks_fold_and_commands_become_symbols() {
        let source = "# a\n# b\nsay hi\n";
        let index = CommandDocument::new(source);
        let folding = index.folding_ranges();
        assert_eq!((folding[0].start_line, folding[0].end_line), (0, 1));
        assert_eq!(folding[0].kind, Some(FoldingRangeKind::Comment));
        let symbols = index.document_symbols(source);
        assert_eq!(symbols[0].name, "say");
        assert_eq!(
            symbols[0].range,
            Range::new(Position::new(2, 0), Position::new(2, 6))
        );
        assert_eq!(
            symbols[0].selection_range,
            Range::new(Position::new(2, 0), Position::new(2, 3))
        );
    }

    #[test]
    fn document_index_reuses_tokens_without_changing_features() {
        let source = "tellraw @a {\"rawtext\":[{\"text\":\"# not a comment 😀\"}]} # real\r\nexecute as @a run function demo/start\r\n";
        let index = CommandDocument::new(source);
        let service = crate::service::McfunctionLanguageService::default();
        assert_eq!(index.function_references(), &function_references(source));
        assert_eq!(index.document_symbols(source), document_symbols(source));
        assert_eq!(
            service.document_symbols_with_index(source, &index),
            index.document_symbols(source)
        );
        assert_eq!(index.folding_ranges(), folding_ranges(source));
        assert_eq!(
            service.folding_ranges_with_index(&index),
            index.folding_ranges()
        );
        assert_eq!(index.formatted(), format_document(source));
        assert_eq!(service.formatting_with_index(&index), index.formatted());
        assert_eq!(
            service.semantic_tokens(source),
            service.semantic_tokens_with_index(source, &index, None)
        );
        let simple = "say hello\n";
        let simple_index = CommandDocument::new(simple);
        let provider = crate::EmptySchemaProvider;
        let position = Position::new(0, 3);
        assert_eq!(
            service.diagnostics_with_provider(simple, &provider),
            service.diagnostics_with_index(simple, &simple_index, &provider)
        );
        assert_eq!(
            service.completions_with_provider(simple, position, &provider),
            service.completions_with_index(simple, &simple_index, position, &provider)
        );
        assert_eq!(
            service.hover_with_provider(simple, position, &provider),
            service.hover_with_index(simple, &simple_index, position, &provider)
        );
        assert_eq!(
            service.signature_help_with_provider(simple, position, &provider),
            service.signature_help_with_index(simple, &simple_index, position, &provider)
        );
        assert!(index
            .function_references()
            .iter()
            .all(|reference| source[reference.range.clone()].contains("demo/start")));
    }
}
