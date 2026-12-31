//! Shared mcfunction language service with LSP adapters.

use std::sync::Arc;

use lsp_types::{CompletionItem, Diagnostic, DocumentSymbol, FoldingRange, Hover, Position};
use salp_project_config::{load_standard_config, RequiresContext, StandardProjectConfig};

use crate::catalog::CommandCatalog;
use crate::features::{CommandDocument, McfunctionPresentation};
use crate::schema::{EmptySchemaProvider, SchemaValueProvider};
use crate::validate::validate_retained_line;
use crate::{scan_jsonc_commands, ParsedEmbeddedMcfunction};
use salp_bedrock_catalog::EmbeddedMcfunctionLeadingSlash;
use salp_text::LineIndex;

/// A JSON argument whose contents are handled by another language service.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EmbeddedJsonArgument {
    /// Byte range in the normalized command source, including the JSON value.
    pub range: std::ops::Range<usize>,
    /// Bedrock schema reference attached to the command argument.
    pub schema_reference: String,
}

#[derive(Debug, Clone)]
pub struct McfunctionSchema {
    pub context: RequiresContext,
    pub extra_commands: Vec<crate::catalog::Command>,
}

impl Default for McfunctionSchema {
    fn default() -> Self {
        Self {
            context: RequiresContext::modern_default(),
            extra_commands: Vec::new(),
        }
    }
}

impl McfunctionSchema {
    pub fn from_project_config(config: &StandardProjectConfig) -> Self {
        let context = RequiresContext::from_standard_config(
            config,
            std::iter::empty::<String>(),
            std::iter::empty::<String>(),
        );
        Self {
            context,
            extra_commands: Vec::new(),
        }
    }
}

#[derive(Debug, Clone)]
pub struct McfunctionLanguageService {
    catalog: Arc<CommandCatalog>,
    schema: McfunctionSchema,
}

/// A standalone mcfunction file or commands embedded at file-definition JSON
/// pointer patterns.
#[derive(Debug, Clone, Copy)]
pub enum McfunctionSource<'a> {
    Standalone {
        source: &'a str,
    },
    Jsonc {
        source: &'a str,
        pointer_patterns: &'a [String],
        leading_slash: EmbeddedMcfunctionLeadingSlash,
    },
    JsoncParsed {
        source: &'a str,
        /// Line index of `source`.
        lines: &'a LineIndex,
        entries: &'a [ParsedEmbeddedMcfunction],
    },
}

impl Default for McfunctionLanguageService {
    fn default() -> Self {
        Self::new(McfunctionSchema::default())
    }
}

impl McfunctionLanguageService {
    pub fn new(schema: McfunctionSchema) -> Self {
        let catalog = installed_catalog(&schema.context, &schema.extra_commands);
        Self { catalog, schema }
    }

    pub fn with_context(context: RequiresContext) -> Self {
        Self::new(McfunctionSchema {
            context,
            extra_commands: Vec::new(),
        })
    }

    pub fn with_target_version(mut self, target_version: Option<String>) -> Self {
        if let Some(target_version) = target_version {
            self.schema.context.target_version = Some(target_version);
        } else {
            self.schema.context = RequiresContext::modern_default();
        }
        self.refresh_catalog();
        self
    }

    pub fn with_nearest_project_config(mut self, path: &std::path::Path) -> Self {
        if let Some(config) = load_standard_config(path) {
            self.schema = McfunctionSchema::from_project_config(&config);
            self.refresh_catalog();
        }
        self
    }

    pub fn with_extra_commands(mut self, commands: Vec<crate::catalog::Command>) -> Self {
        self.schema.extra_commands = commands;
        self.refresh_catalog();
        self
    }

    fn refresh_catalog(&mut self) {
        self.catalog = installed_catalog(&self.schema.context, &self.schema.extra_commands);
    }

    pub fn catalog(&self) -> &CommandCatalog {
        &self.catalog
    }

    /// Locate JSON-data arguments with an attached schema reference in an
    /// indexed command source. This intentionally recognizes nested command
    /// chains as well: `execute ... run tellraw ...` still exposes the
    /// tellraw JSON argument to the host JSON language service.
    pub fn embedded_json_arguments(
        &self,
        source: &str,
        index: &CommandDocument,
    ) -> Vec<EmbeddedJsonArgument> {
        self.embedded_json_arguments_in_lines(source, index, index.lines())
    }

    /// [`Self::embedded_json_arguments`] restricted to the lines that overlap
    /// `offsets` (inclusive on both ends). Arguments never span lines, so this
    /// returns every argument whose range touches `offsets` without
    /// tokenizing the rest of the document.
    pub fn embedded_json_arguments_near(
        &self,
        source: &str,
        index: &CommandDocument,
        offsets: std::ops::RangeInclusive<usize>,
    ) -> Vec<EmbeddedJsonArgument> {
        let lines = index.lines();
        let first = lines.partition_point(|line| line.byte_range.end < *offsets.start());
        let last = lines.partition_point(|line| line.byte_range.start <= *offsets.end());
        self.embedded_json_arguments_in_lines(
            source,
            index,
            lines.get(first..last).unwrap_or_default(),
        )
    }

    fn embedded_json_arguments_in_lines(
        &self,
        source: &str,
        index: &CommandDocument,
        lines: &[crate::CommandLine],
    ) -> Vec<EmbeddedJsonArgument> {
        let mut arguments = Vec::new();
        let mut lexical = Vec::new();
        let mut trace = crate::resolve::ArgumentTrace::default();
        for line in lines {
            if source.get(line.byte_range.clone()).is_none() {
                continue;
            }
            let mut views = index.token_views(line);
            let Some(name) = views.next() else { continue };
            // Attached block states can change the first token during normalization.
            if !name.word.contains('[') && !self.catalog.may_embed_json(name.word) {
                continue;
            }
            lexical.clear();
            lexical.push(name);
            lexical.extend(views);
            let tokens = crate::tokenize::split_attached_block_states(
                &lexical,
                &self.catalog,
                &EmptySchemaProvider,
            );
            let base = line.byte_range.start + line.trimmed_start;
            let traced = trace.trace(&tokens, &self.catalog, &EmptySchemaProvider);
            for (token, slot) in tokens.iter().zip(traced) {
                let Some(argument) = slot
                    .iter()
                    .find(|argument| argument.argument_type == crate::ArgumentType::JsonData)
                else {
                    continue;
                };
                let range = base + token.start..base + token.end;
                if source.get(range.clone()).is_some() {
                    arguments.push(EmbeddedJsonArgument {
                        range,
                        schema_reference: argument
                            .additional
                            .schema_reference
                            .clone()
                            .unwrap_or_else(|| {
                                "bedrock/schema/general/commandJson.json".to_owned()
                            }),
                    });
                }
            }
        }
        arguments
    }

    pub fn findings(&self, source: &str) -> Vec<salp_text::SourceDiagnostic> {
        self.findings_with_provider(source, &EmptySchemaProvider)
    }
    pub fn findings_with_provider(
        &self,
        source: &str,
        provider: &dyn SchemaValueProvider,
    ) -> Vec<salp_text::SourceDiagnostic> {
        self.findings_with_index(&CommandDocument::new(source), provider)
    }
    pub fn findings_with_index(
        &self,
        index: &CommandDocument,
        provider: &dyn SchemaValueProvider,
    ) -> Vec<salp_text::SourceDiagnostic> {
        let mut findings = Vec::new();
        self.append_findings(
            index,
            provider,
            &mut findings,
            &mut Vec::new(),
            &mut Vec::new(),
        );
        findings
    }

    fn append_findings<'doc, 'catalog>(
        &'catalog self,
        index: &'doc CommandDocument,
        provider: &dyn SchemaValueProvider,
        findings: &mut Vec<salp_text::SourceDiagnostic>,
        bindings: &mut Vec<crate::resolve::BoundNode<'catalog>>,
        tokens: &mut Vec<crate::Token<'doc>>,
    ) {
        for indexed in index.lines() {
            index.tokens_into(indexed, tokens);
            let issues = index.ast().issues();
            let first = issues
                .partition_point(|issue| (issue.span.start as usize) < indexed.byte_range.start);
            let end =
                issues.partition_point(|issue| issue.span.start as usize <= indexed.byte_range.end);
            findings.extend(validate_retained_line(
                indexed.byte_range.start,
                indexed.trimmed_start,
                tokens,
                &issues[first..end],
                index.ast().view(),
                &self.catalog,
                provider,
                bindings,
            ));
        }
    }

    pub fn document_findings(
        &self,
        document: McfunctionSource<'_>,
        provider: &dyn SchemaValueProvider,
    ) -> Vec<salp_text::SourceDiagnostic> {
        match document {
            McfunctionSource::Standalone { source } => {
                self.findings_with_provider(source, provider)
            }
            McfunctionSource::Jsonc {
                source,
                pointer_patterns,
                leading_slash,
            } => self.embedded_findings(
                &scan_jsonc_commands(source, pointer_patterns, leading_slash),
                provider,
            ),
            McfunctionSource::JsoncParsed { entries, .. } => {
                self.embedded_findings(entries, provider)
            }
        }
    }
    /// Findings of the commands of a host document, as its byte ranges.
    pub fn embedded_findings(
        &self,
        entries: &[ParsedEmbeddedMcfunction],
        provider: &dyn SchemaValueProvider,
    ) -> Vec<salp_text::SourceDiagnostic> {
        let mut findings = Vec::new();
        let mut bindings = Vec::new();
        let mut tokens = Vec::new();
        for entry in entries {
            let embedded = &entry.embedded;
            if embedded.is_missing_required_slash() {
                let end = embedded.command().chars().next().map_or(0, char::len_utf8);
                findings.push(salp_text::SourceDiagnostic {
                    range: embedded.host_byte_range(0..end),
                    code: Some("salp::mcfunction::embedded::missing_slash".into()),
                    source: Some("salp-mcfunction".into()),
                    message: "Embedded command must start with `/`.".into(),
                    ..Default::default()
                });
                continue;
            }
            if embedded.has_forbidden_leading_slash() {
                findings.push(salp_text::SourceDiagnostic {
                    range: embedded.leading_slash_range(),
                    code: Some("salp::mcfunction::embedded::forbidden_slash".into()),
                    source: Some("salp-mcfunction".into()),
                    message: "Embedded command must not start with `/`.".into(),
                    ..Default::default()
                });
                continue;
            }
            if !embedded.is_active() {
                continue;
            }
            let start = findings.len();
            self.append_findings(
                &entry.index,
                provider,
                &mut findings,
                &mut bindings,
                &mut tokens,
            );
            for finding in &mut findings[start..] {
                finding.range = embedded.host_byte_range(finding.range.clone());
                finding.code = Some(finding.code.take().map_or_else(
                    || "salp::mcfunction::embedded".into(),
                    |code| {
                        format!(
                            "salp::mcfunction::embedded::{}",
                            code.strip_prefix("salp::mcfunction::").unwrap_or(&code)
                        )
                    },
                ));
            }
        }
        findings
    }
    pub fn diagnostics(&self, source: &str) -> Vec<Diagnostic> {
        findings_to_lsp(source, self.findings(source))
    }
    pub fn diagnostics_with_provider(
        &self,
        source: &str,
        provider: &dyn SchemaValueProvider,
    ) -> Vec<Diagnostic> {
        findings_to_lsp(source, self.findings_with_provider(source, provider))
    }
    pub fn diagnostics_with_index(
        &self,
        source: &str,
        index: &CommandDocument,
        provider: &dyn SchemaValueProvider,
    ) -> Vec<Diagnostic> {
        findings_to_lsp(source, self.findings_with_index(index, provider))
    }
    pub fn document_diagnostics(
        &self,
        document: McfunctionSource<'_>,
        provider: &dyn SchemaValueProvider,
    ) -> Vec<Diagnostic> {
        let source = match &document {
            McfunctionSource::Standalone { source }
            | McfunctionSource::Jsonc { source, .. }
            | McfunctionSource::JsoncParsed { source, .. } => *source,
        };
        findings_to_lsp(source, self.document_findings(document, provider))
    }

    pub fn completions(&self, source: &str, position: Position) -> Vec<CompletionItem> {
        self.completions_with_provider(source, position, &EmptySchemaProvider)
    }

    pub fn completions_with_provider(
        &self,
        source: &str,
        position: Position,
        provider: &dyn SchemaValueProvider,
    ) -> Vec<CompletionItem> {
        let index = CommandDocument::new(source);
        self.completions_with_index(source, &index, position, provider)
    }

    pub fn completions_with_index(
        &self,
        source: &str,
        index: &CommandDocument,
        position: Position,
        provider: &dyn SchemaValueProvider,
    ) -> Vec<CompletionItem> {
        self.completions_with_index_and_options(source, index, position, provider, false)
    }

    /// Return completions with documentation populated for an LSP resolve
    /// request. Ordinary completion requests intentionally leave it disabled.
    pub fn completions_with_index_with_documentation(
        &self,
        source: &str,
        index: &CommandDocument,
        position: Position,
        provider: &dyn SchemaValueProvider,
    ) -> Vec<CompletionItem> {
        self.completions_with_index_and_options(source, index, position, provider, true)
    }

    fn completions_with_index_and_options(
        &self,
        source: &str,
        index: &CommandDocument,
        position: Position,
        provider: &dyn SchemaValueProvider,
        include_documentation: bool,
    ) -> Vec<CompletionItem> {
        let line = index.line(source, position.line).unwrap_or_default();
        let tokens = index
            .lines()
            .get(position.line as usize)
            .map(|entry| index.tokens(entry))
            .unwrap_or_default();
        crate::complete::completions_with_tokens(
            line,
            position,
            &tokens,
            index.ast().view(),
            index
                .lines()
                .get(position.line as usize)
                .map_or(0, |entry| entry.byte_range.start + entry.trimmed_start),
            &self.catalog,
            provider,
            include_documentation,
        )
    }

    pub fn document_completions(
        &self,
        document: McfunctionSource<'_>,
        position: Position,
        provider: &dyn SchemaValueProvider,
    ) -> Vec<CompletionItem> {
        self.document_completions_with_options(document, position, provider, false)
    }

    pub fn document_completions_with_documentation(
        &self,
        document: McfunctionSource<'_>,
        position: Position,
        provider: &dyn SchemaValueProvider,
    ) -> Vec<CompletionItem> {
        self.document_completions_with_options(document, position, provider, true)
    }

    fn document_completions_with_options(
        &self,
        document: McfunctionSource<'_>,
        position: Position,
        provider: &dyn SchemaValueProvider,
        include_documentation: bool,
    ) -> Vec<CompletionItem> {
        match document {
            McfunctionSource::Standalone { source } => {
                let index = CommandDocument::new(source);
                self.completions_with_index_and_options(
                    source,
                    &index,
                    position,
                    provider,
                    include_documentation,
                )
            }
            McfunctionSource::Jsonc {
                source,
                pointer_patterns,
                leading_slash,
            } => {
                let entries = scan_jsonc_commands(source, pointer_patterns, leading_slash);
                self.embedded_completions(
                    source,
                    &LineIndex::new(source),
                    &entries,
                    position,
                    provider,
                    include_documentation,
                )
            }
            McfunctionSource::JsoncParsed {
                source,
                lines,
                entries,
            } => self.embedded_completions(
                source,
                lines,
                entries,
                position,
                provider,
                include_documentation,
            ),
        }
    }

    fn embedded_completions(
        &self,
        source: &str,
        lines: &LineIndex,
        entries: &[ParsedEmbeddedMcfunction],
        position: Position,
        provider: &dyn SchemaValueProvider,
        include_documentation: bool,
    ) -> Vec<CompletionItem> {
        let offset = lines.offset(source.len(), position);
        let Some(entry) = active_entry_at(entries, offset) else {
            return Vec::new();
        };
        let positions = entry.embedded.positions(source, lines);
        let items = self.completions_with_index_and_options(
            entry.embedded.command(),
            &entry.index,
            positions.command_position(offset),
            provider,
            include_documentation,
        );
        positions.map_completion_items(items)
    }

    pub fn hover(&self, source: &str, position: Position) -> Option<Hover> {
        self.hover_with_provider(source, position, &EmptySchemaProvider)
    }

    pub fn hover_with_provider(
        &self,
        source: &str,
        position: Position,
        provider: &dyn SchemaValueProvider,
    ) -> Option<Hover> {
        let index = CommandDocument::new(source);
        self.hover_with_index(source, &index, position, provider)
    }

    pub fn hover_with_index(
        &self,
        source: &str,
        index: &CommandDocument,
        position: Position,
        provider: &dyn SchemaValueProvider,
    ) -> Option<Hover> {
        let line = index.line(source, position.line).unwrap_or_default();
        let tokens = index.tokens(index.lines().get(position.line as usize)?);
        crate::complete::hover_with_tokens(line, position, &tokens, &self.catalog, provider)
    }

    pub fn document_hover(
        &self,
        document: McfunctionSource<'_>,
        position: Position,
        provider: &dyn SchemaValueProvider,
    ) -> Option<Hover> {
        match document {
            McfunctionSource::Standalone { source } => {
                self.hover_with_provider(source, position, provider)
            }
            McfunctionSource::Jsonc {
                source,
                pointer_patterns,
                leading_slash,
            } => {
                let entries = scan_jsonc_commands(source, pointer_patterns, leading_slash);
                self.embedded_hover(
                    source,
                    &LineIndex::new(source),
                    &entries,
                    position,
                    provider,
                )
            }
            McfunctionSource::JsoncParsed {
                source,
                lines,
                entries,
            } => self.embedded_hover(source, lines, entries, position, provider),
        }
    }

    fn embedded_hover(
        &self,
        source: &str,
        lines: &LineIndex,
        entries: &[ParsedEmbeddedMcfunction],
        position: Position,
        provider: &dyn SchemaValueProvider,
    ) -> Option<Hover> {
        let offset = lines.offset(source.len(), position);
        let entry = active_entry_at(entries, offset)?;
        let positions = entry.embedded.positions(source, lines);
        let hover = self.hover_with_index(
            entry.embedded.command(),
            &entry.index,
            positions.command_position(offset),
            provider,
        )?;
        Some(positions.map_hover(hover))
    }

    pub fn signature_help_with_provider(
        &self,
        source: &str,
        position: Position,
        provider: &dyn SchemaValueProvider,
    ) -> Option<lsp_types::SignatureHelp> {
        let index = CommandDocument::new(source);
        self.signature_help_with_index(source, &index, position, provider)
    }

    pub fn signature_help_with_index(
        &self,
        source: &str,
        index: &CommandDocument,
        position: Position,
        provider: &dyn SchemaValueProvider,
    ) -> Option<lsp_types::SignatureHelp> {
        let line = index.line(source, position.line).unwrap_or_default();
        let tokens = index.tokens(index.lines().get(position.line as usize)?);
        crate::complete::signature_help_with_tokens(
            line,
            Position::new(0, position.character),
            &tokens,
            &self.catalog,
            provider,
        )
    }

    pub fn signature_help(
        &self,
        source: &str,
        position: Position,
    ) -> Option<lsp_types::SignatureHelp> {
        self.signature_help_with_provider(source, position, &EmptySchemaProvider)
    }

    pub fn document_signature_help(
        &self,
        document: McfunctionSource<'_>,
        position: Position,
        provider: &dyn SchemaValueProvider,
    ) -> Option<lsp_types::SignatureHelp> {
        match document {
            McfunctionSource::Standalone { source } => {
                self.signature_help_with_provider(source, position, provider)
            }
            McfunctionSource::Jsonc {
                source,
                pointer_patterns,
                leading_slash,
            } => {
                let entries = scan_jsonc_commands(source, pointer_patterns, leading_slash);
                self.embedded_signature_help(
                    source,
                    &LineIndex::new(source),
                    &entries,
                    position,
                    provider,
                )
            }
            McfunctionSource::JsoncParsed {
                source,
                lines,
                entries,
            } => self.embedded_signature_help(source, lines, entries, position, provider),
        }
    }

    fn embedded_signature_help(
        &self,
        source: &str,
        lines: &LineIndex,
        entries: &[ParsedEmbeddedMcfunction],
        position: Position,
        provider: &dyn SchemaValueProvider,
    ) -> Option<lsp_types::SignatureHelp> {
        let offset = lines.offset(source.len(), position);
        let entry = active_entry_at(entries, offset)?;
        let positions = entry.embedded.positions(source, lines);
        self.signature_help_with_index(
            entry.embedded.command(),
            &entry.index,
            positions.command_position(offset),
            provider,
        )
    }

    pub fn semantic_tokens(&self, source: &str) -> lsp_types::SemanticTokens {
        let index = CommandDocument::new(source);
        self.semantic_tokens_with_index(source, &index, None)
    }

    pub fn semantic_tokens_for_range(
        &self,
        source: &str,
        line_range: Option<(u32, u32)>,
    ) -> lsp_types::SemanticTokens {
        match line_range {
            Some((first, last)) => {
                crate::semantic_tokens::for_window(source, &self.catalog, first, last)
            }
            None => self.semantic_tokens(source),
        }
    }

    pub fn semantic_tokens_with_index(
        &self,
        source: &str,
        index: &CommandDocument,
        line_range: Option<(u32, u32)>,
    ) -> lsp_types::SemanticTokens {
        crate::semantic_tokens::semantic_tokens_for_index(source, index, &self.catalog, line_range)
    }

    pub fn semantic_tokens_with_index_positions<F>(
        &self,
        source: &str,
        index: &CommandDocument,
        line_range: Option<(u32, u32)>,
        position: F,
    ) -> lsp_types::SemanticTokens
    where
        F: FnMut(usize) -> Position,
    {
        crate::semantic_tokens::semantic_tokens_for_index_with_positions(
            source,
            index,
            &self.catalog,
            line_range,
            position,
        )
    }

    /// Highlight a standalone document and visit the byte range of each JSON
    /// argument using the same overload decisions, including incomplete input.
    pub fn semantic_tokens_with_json_ranges(
        &self,
        index: &CommandDocument,
        line_range: Option<(u32, u32)>,
        position: impl FnMut(usize) -> Position,
        json: impl FnMut(std::ops::Range<usize>),
    ) -> lsp_types::SemanticTokens {
        crate::semantic_tokens::with_json_ranges(
            index.source(),
            index,
            &self.catalog,
            line_range,
            position,
            json,
        )
    }

    pub fn document_semantic_tokens(
        &self,
        document: McfunctionSource<'_>,
        range: Option<lsp_types::Range>,
    ) -> lsp_types::SemanticTokens {
        match document {
            McfunctionSource::Standalone { source } => {
                let line_range = range.map(|range| (range.start.line, range.end.line));
                self.semantic_tokens_for_range(source, line_range)
            }
            McfunctionSource::Jsonc {
                source,
                pointer_patterns,
                leading_slash,
            } => {
                let entries = scan_jsonc_commands(source, pointer_patterns, leading_slash);
                self.embedded_semantic_tokens(source, &LineIndex::new(source), &entries, range)
            }
            McfunctionSource::JsoncParsed {
                source,
                lines,
                entries,
            } => self.embedded_semantic_tokens(source, lines, entries, range),
        }
    }

    fn embedded_semantic_tokens(
        &self,
        source: &str,
        lines: &LineIndex,
        entries: &[ParsedEmbeddedMcfunction],
        range: Option<lsp_types::Range>,
    ) -> lsp_types::SemanticTokens {
        crate::semantic_tokens::for_entries(source, lines, entries, range, &self.catalog)
    }

    pub fn document_symbols_with_index(
        &self,
        source: &str,
        index: &CommandDocument,
    ) -> Vec<DocumentSymbol> {
        index.document_symbols(source)
    }

    pub fn folding_ranges_with_index(&self, index: &CommandDocument) -> Vec<FoldingRange> {
        index.folding_ranges()
    }

    pub fn formatting_with_index(&self, index: &CommandDocument) -> String {
        index.formatted()
    }

    pub fn function_reference_at(
        &self,
        index: &CommandDocument,
        offset: usize,
    ) -> Option<crate::FunctionReference> {
        index.function_reference_at(offset)
    }
}

/// The command whose host string holds the host byte `offset`, when it runs.
fn active_entry_at(
    entries: &[ParsedEmbeddedMcfunction],
    offset: usize,
) -> Option<&ParsedEmbeddedMcfunction> {
    entries
        .iter()
        .find(|entry| entry.embedded.contains_host_offset(offset) && entry.embedded.is_active())
}

fn installed_catalog(
    context: &RequiresContext,
    extra: &[crate::catalog::Command],
) -> Arc<CommandCatalog> {
    let catalog = CommandCatalog::for_context(context)
        .unwrap_or_else(|_| CommandCatalog::bundled().expect("bundled command catalog"));
    if extra.is_empty() {
        catalog
    } else {
        Arc::new(merge_extra_commands(catalog.as_ref().clone(), extra))
    }
}

fn merge_extra_commands(
    mut catalog: CommandCatalog,
    extra: &[crate::catalog::Command],
) -> CommandCatalog {
    for command in extra {
        catalog.push_command(command.clone());
    }
    catalog
}

fn findings_to_lsp(source: &str, findings: Vec<salp_text::SourceDiagnostic>) -> Vec<Diagnostic> {
    if findings.is_empty() {
        return Vec::new();
    }
    let lines = LineIndex::new(source);
    findings
        .iter()
        .map(|finding| finding.to_lsp(source, &lines))
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn position_at(source: &str, offset: usize) -> Position {
        let before = &source[..offset];
        let line = before.bytes().filter(|byte| *byte == b'\n').count() as u32;
        let line_start = before.rfind('\n').map_or(0, |index| index + 1);
        Position::new(
            line,
            source[line_start..offset]
                .chars()
                .map(|character| character.len_utf16() as u32)
                .sum(),
        )
    }

    #[test]
    fn default_service_shares_the_bundled_catalog_until_commands_are_added() {
        use crate::{AdditionalData, ArgumentType, Command, CommandArgument};

        let bundled = CommandCatalog::bundled().expect("catalog");
        let service = McfunctionLanguageService::default();
        assert!(std::ptr::eq(service.catalog(), bundled.as_ref()));

        let versioned = service.clone().with_target_version(Some("1.19.0".into()));
        assert!(!std::ptr::eq(versioned.catalog(), bundled.as_ref()));

        let custom = McfunctionLanguageService::default().with_extra_commands(vec![Command {
            command_name: "custom_probe".into(),
            description: String::new(),
            arguments: vec![CommandArgument {
                argument_name: "payload".into(),
                description: String::new(),
                argument_type: ArgumentType::String,
                is_optional: false,
                allow_multiple: false,
                additional: AdditionalData::default(),
            }],
        }]);
        assert!(!std::ptr::eq(custom.catalog(), bundled.as_ref()));
        assert!(custom.catalog().command_names.contains("custom_probe"));
        assert!(custom.catalog().command_names.contains("say"));
    }

    #[test]
    fn embedded_batches_keep_host_order_and_independent_findings() {
        let service = McfunctionLanguageService::default();
        let source = r#"{"commands":["/say 🌍","/teleport @s 1 2 3","/missing_cmd","/say end"]}"#;
        let mut entries = scan_jsonc_commands(
            source,
            &["/commands/*".into()],
            EmbeddedMcfunctionLeadingSlash::Required,
        );
        assert_eq!(entries.len(), 4);
        let lines = LineIndex::new(source);
        let expected = service.embedded_semantic_tokens(source, &lines, &entries, None);
        assert!(!expected.data.is_empty());
        entries.reverse();
        assert_eq!(
            expected,
            service.embedded_semantic_tokens(source, &lines, &entries, None)
        );
        let separate: Vec<_> = entries
            .iter()
            .flat_map(|entry| {
                service.embedded_findings(std::slice::from_ref(entry), &EmptySchemaProvider)
            })
            .collect();
        assert!(!separate.is_empty());
        assert_eq!(
            separate,
            service.embedded_findings(&entries, &EmptySchemaProvider)
        );
    }

    #[test]
    fn slash_required_embedded_commands_are_strict_for_every_editor_api() {
        let service = McfunctionLanguageService::default();
        let patterns = vec!["/commands/*".into()];
        let source = r#"{
  "commands": ["/tprt @s", "/say hello", "/teleport @s ", "event:name", ""]
}"#;
        let entries =
            scan_jsonc_commands(source, &patterns, EmbeddedMcfunctionLeadingSlash::Required);
        let lines = LineIndex::new(source);
        let document = McfunctionSource::JsoncParsed {
            source,
            lines: &lines,
            entries: &entries,
        };
        let diagnostics = service.document_diagnostics(document, &EmptySchemaProvider);
        assert!(diagnostics.iter().any(|diagnostic| {
            diagnostic.code.as_ref().is_some_and(|code| {
                matches!(
                    code,
                    lsp_types::NumberOrString::String(code) if code.contains("embedded")
                )
            }) && diagnostic.range.start == position_at(source, source.find("tprt").unwrap())
        }));
        let missing_slash = diagnostics
            .iter()
            .find(|diagnostic| diagnostic.message.contains("must start with `/`"))
            .expect("missing slash diagnostic");
        assert_eq!(
            missing_slash.range.start,
            position_at(source, source.find("event:name").unwrap())
        );

        let partial = source.find("tprt").unwrap() + 4;
        let completions = service.document_completions(
            document,
            position_at(source, partial),
            &EmptySchemaProvider,
        );
        assert!(completions.iter().any(|item| item.label == "teleport"));

        let empty = source.rfind("\"\"").unwrap() + 1;
        let completions = service.document_completions(
            document,
            position_at(source, empty),
            &EmptySchemaProvider,
        );
        assert!(completions.is_empty());

        let slashless = source.find("event:name").unwrap() + "event".len();
        assert!(service
            .document_completions(
                document,
                position_at(source, slashless),
                &EmptySchemaProvider,
            )
            .is_empty());
        assert!(service
            .document_hover(
                document,
                position_at(source, slashless),
                &EmptySchemaProvider,
            )
            .is_none());

        let say = source.find("say hello").unwrap() + 1;
        assert!(service
            .document_hover(document, position_at(source, say), &EmptySchemaProvider)
            .is_some());
        let teleport = source.find("teleport @s ").unwrap() + "teleport @s ".len();
        assert!(service
            .document_signature_help(
                document,
                position_at(source, teleport),
                &EmptySchemaProvider,
            )
            .is_some());
        assert!(!service
            .document_semantic_tokens(document, None)
            .data
            .is_empty());
    }

    #[test]
    fn discovers_tellraw_json_arguments_inside_execute_chains() {
        let service = McfunctionLanguageService::default();
        let source = r#"execute as @s run tellraw @a {"rawtext":[{"text":"Hello"}]}"#;
        let index = CommandDocument::new(source);
        let arguments = service.embedded_json_arguments(source, &index);

        assert_eq!(arguments.len(), 1);
        assert_eq!(
            &source[arguments[0].range.clone()],
            r#"{"rawtext":[{"text":"Hello"}]}"#
        );
        assert_eq!(
            arguments[0].schema_reference,
            "/data/bedrock/schema/general/tellraw.json"
        );
    }

    #[test]
    fn embedded_json_commands_respect_slashless_definition_style() {
        let service = McfunctionLanguageService::default();
        let source = r#"{"commands":["","/say hello"]}"#;
        let entries = scan_jsonc_commands(
            source,
            &["/commands/*".into()],
            EmbeddedMcfunctionLeadingSlash::Forbidden,
        );
        let lines = LineIndex::new(source);
        let document = McfunctionSource::JsoncParsed {
            source,
            lines: &lines,
            entries: &entries,
        };
        let diagnostics = service.document_diagnostics(document, &EmptySchemaProvider);
        assert!(diagnostics
            .iter()
            .any(|diagnostic| diagnostic.message.contains("must not start with `/`")));

        let empty = source.find("\"\"").unwrap() + 1;
        let completions = service.document_completions(
            document,
            position_at(source, empty),
            &EmptySchemaProvider,
        );
        let say = completions
            .iter()
            .find(|item| item.label == "say")
            .expect("say completion");
        let inserted = say.insert_text.as_deref().or_else(|| {
            say.text_edit.as_ref().map(|edit| match edit {
                lsp_types::CompletionTextEdit::Edit(edit) => edit.new_text.as_str(),
                lsp_types::CompletionTextEdit::InsertAndReplace(edit) => edit.new_text.as_str(),
            })
        });
        assert!(inserted.is_none_or(|inserted| !inserted.starts_with('/')));
    }
}
