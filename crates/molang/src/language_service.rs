//! Catalog-aware Molang language service.

use std::borrow::Cow;
use std::collections::{BTreeMap, HashMap, VecDeque};
use std::path::Path;
use std::sync::{Arc, Mutex, OnceLock};

use lsp_types::{
    CompletionItem, CompletionItemKind, Documentation, Hover, HoverContents, MarkupContent,
    MarkupKind, ParameterInformation, ParameterLabel, Position, SemanticTokenModifier,
    SemanticTokens, SemanticTokensLegend, SignatureHelp, SignatureInformation,
};
use salp_json::FuzzyQuery;
use salp_project_config::load_standard_config;
use salp_text::LineIndex;

use crate::ast::{MolangKind, MolangNode};
use crate::definitions;
use crate::diagnostics;
use crate::math_builtin::MathBuiltin;
use crate::parser::{parse, parse_with_version, Parsed, ParsedEmbeddedMolang};
use crate::semantic_tokens::{
    embedded_source_intersects_range, encode_semantic_spans, filter_spans_for_range,
    semantic_spans, semantic_token_types, span_intersects_range,
};
use crate::{MolangVersion, Span};

/// Extra names and documentation supplied by an editor integration.
#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct MolangSchema {
    pub symbols: BTreeMap<String, String>,
    /// Optional project target version filtering signature availability.
    pub target_version: Option<String>,
}

/// Preformatted, target-specific completion metadata shared by document
/// requests. Source-derived paths are added on top of this immutable index.
#[derive(Debug, Clone)]
pub struct MolangCompletionIndex {
    entries: Arc<[CompletionEntry]>,
    schema: MolangSchema,
}

/// Immutable completion metadata without the many unused optional LSP fields.
#[derive(Debug, Clone)]
struct CompletionEntry {
    label: String,
    detail: Option<String>,
}
impl CompletionEntry {
    fn item(&self) -> CompletionItem {
        CompletionItem {
            label: self.label.clone(),
            detail: self.detail.clone(),
            kind: Some(CompletionItemKind::FUNCTION),
            ..Default::default()
        }
    }
}

impl MolangCompletionIndex {
    fn cached(schema: &MolangSchema) -> Arc<Self> {
        // Bounded cache shared by cloned services and by DB/LSP entry points.
        type Cache = VecDeque<(MolangSchema, Arc<MolangCompletionIndex>)>;
        static CACHE: OnceLock<Mutex<Cache>> = OnceLock::new();
        let cache = CACHE.get_or_init(|| Mutex::new(VecDeque::new()));
        {
            let mut entries = cache.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(position) = entries.iter().position(|(key, _)| key == schema) {
                let entry = entries.remove(position).unwrap();
                let index = Arc::clone(&entry.1);
                entries.push_back(entry);
                return index;
            }
        }
        let index = Arc::new(Self::new(schema));
        let mut entries = cache.lock().unwrap_or_else(|e| e.into_inner());
        if entries.len() == 16 {
            entries.pop_front();
        }
        entries.push_back((schema.clone(), Arc::clone(&index)));
        index
    }
    fn new(schema: &MolangSchema) -> Self {
        // A signature has its own hover documentation, so completion_item
        // omits its detail. Avoid formatting that discarded text per target.
        static BUILTINS: OnceLock<BTreeMap<&str, Option<String>>> = OnceLock::new();
        let builtins = BUILTINS.get_or_init(|| {
            let mut names = BTreeMap::new();
            for (name, doc) in [
                ("math", "Built-in Molang math functions"),
                ("query", "Host query namespace"),
                ("variable", "Global variable namespace"),
                ("temp", "Temporary variable namespace"),
                ("context", "Context namespace"),
                (
                    "array",
                    "Render controller arrays (`Array.skins[query.variant]`), declared under `arrays`",
                ),
                (
                    "geometry",
                    "Render controller geometry by the entity's name for it (`Geometry.default`)",
                ),
                (
                    "texture",
                    "Render controller texture by the entity's name for it (`Texture.default`)",
                ),
                (
                    "material",
                    "Render controller material by the entity's name for it (`Material.default`)",
                ),
                ("loop", "Repeat an expression"),
                ("for_each", "Iterate an array"),
                ("return", "Return from a block"),
            ] {
                names.insert(name, Some(doc.to_owned()));
            }
            for signature in definitions::signatures() {
                if signature.name.starts_with("math.") || signature.name.starts_with("query.") {
                    names.insert(signature.name, None);
                }
            }
            names
        });
        let target = schema.target_version.as_deref();
        let mut names = builtins.clone();
        names.retain(|name, _| {
            if name.starts_with("query.") {
                definitions::is_known_query_for(name, target)
            } else if name.starts_with("math.") {
                definitions::signature_for(name, target).is_some()
            } else {
                true
            }
        });
        // A variable unavailable for the target still carries its descriptive detail.
        for signature in definitions::engine_variables() {
            let detail = definitions::signature_for(signature.name, target)
                .is_none()
                .then(|| {
                    format!(
                        "{} — {}",
                        definitions::signature_title(signature),
                        signature.documentation
                    )
                });
            names.insert(signature.name, detail);
        }
        for (name, doc) in &schema.symbols {
            names.insert(
                name,
                definitions::signature_for(name, target)
                    .is_none()
                    .then(|| doc.clone()),
            );
        }
        let entries = names
            .into_iter()
            .map(|(label, detail)| CompletionEntry {
                label: label.to_owned(),
                detail,
            })
            .collect::<Vec<_>>();
        Self {
            entries: entries.into(),
            schema: schema.clone(),
        }
    }
}

/// Stateful catalog-aware LSP adapter. A host owns document lifecycle and
/// JSON-RPC transport.
#[derive(Debug, Clone)]
pub struct MolangLanguageService {
    pub schema: MolangSchema,
    completion_index: Arc<MolangCompletionIndex>,
}

impl Default for MolangLanguageService {
    fn default() -> Self {
        Self::new(MolangSchema::default())
    }
}

/// A document presented to the language service. JSONC documents are scanned
/// using the configured RFC 6901 pointer patterns and the embedded string is
/// treated as the Molang source for editor features.
#[derive(Debug, Clone, Copy)]
pub enum MolangSource<'a> {
    Standalone {
        source: &'a str,
    },
    Jsonc {
        source: &'a str,
        pointer_patterns: &'a [String],
    },
    JsoncParsed {
        source: &'a str,
        entries: &'a [ParsedEmbeddedMolang],
    },
}

impl MolangLanguageService {
    pub fn new(schema: MolangSchema) -> Self {
        let completion_index = MolangCompletionIndex::cached(&schema);
        Self {
            schema,
            completion_index,
        }
    }

    pub fn with_target_version(mut self, target_version: Option<String>) -> Self {
        self.schema.target_version = target_version;
        self.completion_index = MolangCompletionIndex::cached(&self.schema);
        self
    }

    /// Apply the `targetVersion` from the closest project-standard
    /// `config.json`. Missing or malformed config leaves this service on the
    /// newest bundled catalog.
    pub fn with_nearest_project_config(mut self, path: &Path) -> Self {
        self.schema.target_version =
            load_standard_config(path).and_then(|config| config.target_version);
        self.completion_index = MolangCompletionIndex::cached(&self.schema);
        self
    }

    /// Parse `source` using the [`MolangVersion`] derived from `target_version`
    /// when configured, or [`MolangVersion::LATEST`] otherwise.
    fn parse_for_target(&self, source: &str) -> Parsed {
        match self
            .schema
            .target_version
            .as_deref()
            .and_then(MolangVersion::from_engine_version_str)
        {
            Some(version) => parse_with_version(source, version),
            None => parse(source),
        }
    }

    /// Validate a standalone Molang document using UTF-8 byte spans.
    pub fn findings(&self, source: &str) -> Vec<salp_text::SourceDiagnostic> {
        let parsed = self.parse_for_target(source);
        self.findings_parsed(&parsed)
    }

    /// Validate a source using a parser result retained by an editor document
    /// snapshot. This keeps diagnostics, completion, and other features from
    /// reparsing the same version when the host already has an AST.
    pub fn findings_parsed(&self, parsed: &Parsed) -> Vec<salp_text::SourceDiagnostic> {
        self.findings_parsed_in_context(parsed, None)
    }

    fn findings_parsed_in_context(
        &self,
        parsed: &Parsed,
        context: Option<&crate::MolangContext>,
    ) -> Vec<salp_text::SourceDiagnostic> {
        self.findings_parsed_with_messages(parsed, context, &mut QueryContextMessages::new())
    }

    fn findings_parsed_with_messages(
        &self,
        parsed: &Parsed,
        context: Option<&crate::MolangContext>,
        messages: &mut QueryContextMessages,
    ) -> Vec<salp_text::SourceDiagnostic> {
        let mut diagnostics = parsed
            .diagnostics()
            .iter()
            .cloned()
            .map(|d| {
                let help = d.help();
                salp_text::SourceDiagnostic {
                    range: d.span.range(),
                    severity: salp_text::Severity::Error,
                    code: Some(d.code().into()),
                    source: Some("salp-molang".into()),
                    message: diagnostics::display_message(
                        crate::parser::diagnostic_message(parsed.expression.source(), &d),
                        help,
                    ),
                    help: help.map(Cow::from),
                    undeclared: None,
                }
            })
            .collect::<Vec<_>>();
        diagnostics.extend(builtin_diagnostics(parsed, &self.schema, context, messages));
        diagnostics
    }

    /// Validate standalone or embedded sources without converting byte spans to positions.
    pub fn document_findings(
        &self,
        document: MolangSource<'_>,
    ) -> Vec<salp_text::SourceDiagnostic> {
        match document {
            MolangSource::Standalone { source } => self.findings(source),
            MolangSource::Jsonc {
                source,
                pointer_patterns,
            } => crate::scan_jsonc_strings(source, pointer_patterns)
                .into_iter()
                .flat_map(|embedded| {
                    if embedded.decoded.is_empty() && embedded.version.is_none() {
                        return Vec::new();
                    }
                    let findings = match embedded.version {
                        Some(raw) => {
                            let parsed =
                                parse_with_version(&embedded.decoded, MolangVersion::from_raw(raw));
                            self.findings_parsed(&parsed)
                        }
                        None => self.findings(&embedded.decoded),
                    };
                    findings
                        .into_iter()
                        .map(move |mut finding| {
                            finding.range = embedded.source_span_for(finding.range);
                            finding.code = embedded_code(finding.code);
                            finding
                        })
                        .collect()
                })
                .collect(),
            MolangSource::JsoncParsed { entries, .. } => {
                let mut messages = QueryContextMessages::new();
                entries
                    .iter()
                    .flat_map(|embedded| {
                        self.embedded_findings_with_messages(embedded, &mut messages)
                    })
                    .collect()
            }
        }
    }

    pub fn embedded_findings_parsed(
        &self,
        embedded: &ParsedEmbeddedMolang,
    ) -> Vec<salp_text::SourceDiagnostic> {
        self.embedded_findings_with_messages(embedded, &mut QueryContextMessages::new())
    }

    fn embedded_findings_with_messages(
        &self,
        embedded: &ParsedEmbeddedMolang,
        messages: &mut QueryContextMessages,
    ) -> Vec<salp_text::SourceDiagnostic> {
        if embedded.embedded.decoded.is_empty() && embedded.embedded.version.is_none() {
            return Vec::new();
        }
        let findings = self.findings_parsed_with_messages(
            &embedded.parsed,
            restricted_query_context(&embedded.context),
            messages,
        );
        let mut mapped = Vec::with_capacity(findings.len());
        for mut finding in findings {
            finding.code = embedded_code(finding.code);
            if embedded.embedded.source_parts.is_empty() {
                finding.range = embedded.embedded.source_span_for(finding.range);
                mapped.push(finding);
            } else {
                for range in embedded.embedded.source_ranges_for(finding.range.clone()) {
                    let mut part = finding.clone();
                    part.range = range;
                    mapped.push(part);
                }
            }
        }
        mapped
    }

    pub fn diagnostics(&self, source: &str) -> Vec<lsp_types::Diagnostic> {
        findings_to_lsp(source, self.findings(source))
    }
    pub fn diagnostics_parsed(&self, source: &str, parsed: &Parsed) -> Vec<lsp_types::Diagnostic> {
        findings_to_lsp(source, self.findings_parsed(parsed))
    }
    pub fn document_diagnostics(&self, document: MolangSource<'_>) -> Vec<lsp_types::Diagnostic> {
        let source = match &document {
            MolangSource::Standalone { source }
            | MolangSource::Jsonc { source, .. }
            | MolangSource::JsoncParsed { source, .. } => *source,
        };
        findings_to_lsp(source, self.document_findings(document))
    }
    pub fn completions(&self, source: &str, position: Position) -> Vec<CompletionItem> {
        let parsed = parse(source);
        self.completions_parsed(source, position, &parsed)
    }

    /// Completion using a parser result retained by a document snapshot.
    /// Built-in metadata is independent of the source and path completion is
    /// collected from the already-parsed expression tree.
    pub fn completions_parsed(
        &self,
        source: &str,
        position: Position,
        parsed: &Parsed,
    ) -> Vec<CompletionItem> {
        self.completions_parsed_with_options(source, position, parsed, false)
    }

    /// Completion using a retained parser result with documentation enabled.
    pub fn completions_parsed_with_documentation(
        &self,
        source: &str,
        position: Position,
        parsed: &Parsed,
    ) -> Vec<CompletionItem> {
        self.completions_parsed_with_options(source, position, parsed, true)
    }

    fn completions_parsed_with_options(
        &self,
        source: &str,
        position: Position,
        parsed: &Parsed,
        include_documentation: bool,
    ) -> Vec<CompletionItem> {
        self.completions_parsed_in_context(source, position, parsed, include_documentation, None)
    }

    fn completions_parsed_in_context(
        &self,
        source: &str,
        position: Position,
        parsed: &Parsed,
        include_documentation: bool,
        context: Option<&crate::MolangContext>,
    ) -> Vec<CompletionItem> {
        let render_controller = context.is_some_and(is_render_controller);
        let context = context.and_then(restricted_query_context);
        let allowed = |label: &str| {
            (render_controller || !is_resource_namespace(label))
                && match context {
                    Some(context) => completion_allowed(label, context),
                    // An unknown environment sets no engine variables.
                    None => definitions::engine_variable_label(label).is_none(),
                }
        };
        // A path the document names is offered whatever the game sets: where
        // it sets none, `v.entity_scale` is the author's own variable.
        let named =
            |label: &str| definitions::engine_variable_label(label).is_some() || allowed(label);
        let offset = parsed.line_index().offset(source.len(), position);
        let prefix = source[..offset.min(source.len())]
            .rsplit(|c: char| !(c.is_ascii_alphanumeric() || c == '.' || c == '_'))
            .next()
            .unwrap_or("");
        let index = if self.completion_index.schema == self.schema {
            Arc::clone(&self.completion_index)
        } else {
            MolangCompletionIndex::cached(&self.schema)
        };
        let indexed = |label: &str| {
            index
                .entries
                .binary_search_by(|item| item.label.as_str().cmp(label))
                .is_ok()
                && allowed(label)
        };
        if prefix.is_empty() {
            let mut items = index
                .entries
                .iter()
                .filter(|item| allowed(&item.label))
                .map(CompletionEntry::item)
                .collect::<Vec<_>>();
            let indexed_count = items.len();
            let paths = parsed.paths.get_or_init(|| {
                let mut paths = BTreeMap::new();
                collect_paths(parsed.expression.root(), &mut paths);
                paths.into_keys().collect()
            });
            for label in paths {
                if !named(label) {
                    continue;
                }
                if !indexed(label) {
                    items.push(completion_item(
                        &self.schema,
                        label.clone(),
                        "Referenced in this document".into(),
                        false,
                    ));
                }
            }
            if items.len() != indexed_count {
                items.sort_unstable_by(|a, b| a.label.cmp(&b.label));
            }
            if include_documentation {
                for item in &mut items {
                    item.documentation = completion_documentation(&self.schema, &item.label);
                }
            }
            return items;
        }
        // `q.`, `v.`, `t.` and `c.` complete the same members as their long
        // namespaces; document paths are compared in the same expanded form.
        let expanded_prefix = expand_short_namespace(prefix);
        let query = FuzzyQuery::new(&expanded_prefix);
        let mut scored = index
            .entries
            .iter()
            .filter_map(|item| {
                query
                    .score(&item.label)
                    .filter(|_| allowed(&item.label))
                    .map(|score| (score, item.label.as_str(), Some(item)))
            })
            .collect::<Vec<_>>();
        let paths = parsed.paths.get_or_init(|| {
            let mut paths = BTreeMap::new();
            collect_paths(parsed.expression.root(), &mut paths);
            paths.into_keys().collect()
        });
        for label in paths {
            // The partial path being typed is itself a document path; never
            // offer it back as a completion.
            if label == prefix || label.ends_with('.') || !named(label) {
                continue;
            }
            if let Some(score) = query.score(&expand_short_namespace(label)) {
                if !indexed(label) {
                    scored.push((score, label.as_str(), None));
                }
            }
        }
        scored.sort_unstable_by(|(left_score, left, _), (right_score, right, _)| {
            right_score.cmp(left_score).then_with(|| left.cmp(right))
        });
        let qualified = prefix.contains('.');
        let items = scored
            .into_iter()
            .map(|(_, label, entry)| {
                let mut item = entry.map_or_else(
                    || {
                        completion_item(
                            &self.schema,
                            label.to_owned(),
                            "Referenced in this document".into(),
                            false,
                        )
                    },
                    CompletionEntry::item,
                );
                if include_documentation {
                    item.documentation = completion_documentation(&self.schema, &item.label);
                }
                if qualified {
                    item.insert_text = Some(
                        item.label
                            .rsplit('.')
                            .next()
                            .unwrap_or(&item.label)
                            .to_owned(),
                    );
                }
                item
            })
            .collect();
        items
    }

    pub fn document_completions(
        &self,
        document: MolangSource<'_>,
        position: Position,
    ) -> Vec<CompletionItem> {
        self.document_completions_with_options(document, position, false)
    }

    /// Return embedded-document completions with documentation enabled for an
    /// LSP resolve request.
    pub fn document_completions_with_documentation(
        &self,
        document: MolangSource<'_>,
        position: Position,
    ) -> Vec<CompletionItem> {
        self.document_completions_with_options(document, position, true)
    }

    fn document_completions_with_options(
        &self,
        document: MolangSource<'_>,
        position: Position,
        include_documentation: bool,
    ) -> Vec<CompletionItem> {
        match document {
            MolangSource::Standalone { source } => self.completions_parsed_with_options(
                source,
                position,
                &parse(source),
                include_documentation,
            ),
            MolangSource::Jsonc {
                source,
                pointer_patterns,
            } => {
                let offset = LineIndex::new(source).offset(source.len(), position);
                crate::scan_jsonc_strings(source, pointer_patterns)
                    .into_iter()
                    .find(|embedded| {
                        offset >= embedded.source_span.start && offset <= embedded.source_span.end
                    })
                    .map(|embedded| {
                        let decoded_offset = embedded
                            .decoded_byte_spans
                            .partition_point(|span| span.end <= offset);
                        self.completions_parsed_with_options(
                            &embedded.decoded,
                            LineIndex::new(&embedded.decoded)
                                .position(&embedded.decoded, decoded_offset),
                            &parse(&embedded.decoded),
                            include_documentation,
                        )
                    })
                    .unwrap_or_default()
            }
            MolangSource::JsoncParsed { source, entries } => {
                let offset = LineIndex::new(source).offset(source.len(), position);
                entries
                    .iter()
                    .find(|entry| entry.embedded.contains_host_offset(offset))
                    .map(|entry| {
                        self.embedded_completions_parsed_at_offset(
                            entry,
                            offset,
                            include_documentation,
                        )
                    })
                    .unwrap_or_default()
            }
        }
    }

    /// Completion in one retained JSON string at a byte offset in its host.
    /// Callers with a host line index can avoid rebuilding that index merely
    /// to convert an LSP position. Offsets outside this entry return no items.
    pub fn embedded_completions_parsed_at_offset(
        &self,
        entry: &ParsedEmbeddedMolang,
        host_offset: usize,
        include_documentation: bool,
    ) -> Vec<CompletionItem> {
        let Some(position) = embedded_position_at_offset(entry, host_offset) else {
            return Vec::new();
        };
        self.completions_parsed_in_context(
            &entry.embedded.decoded,
            position,
            &entry.parsed,
            include_documentation,
            Some(&entry.context),
        )
    }

    /// Hover in a retained JSON string, using its existing decoded line index
    /// and a byte offset computed by the host's current-version line index.
    pub fn embedded_hover_parsed_at_offset(
        &self,
        entry: &ParsedEmbeddedMolang,
        host_offset: usize,
    ) -> Option<Hover> {
        let position = embedded_position_at_offset(entry, host_offset)?;
        // An engine variable is documented only where the game sets it.
        let source = entry.embedded.decoded.as_str();
        let offset = LineIndex::new(source).offset(source.len(), position);
        if let Some(signature) =
            builtin_word_at(source, offset).and_then(definitions::engine_variable_label)
        {
            return definitions::engine_variable_allowed(signature, &entry.context)
                .then(|| markdown_hover(definitions::hover_documentation(signature)));
        }
        let version_check = definitions::VersionCheck::for_expression(
            &entry.parsed.expression,
            self.schema.target_version.as_deref(),
        );
        self.hover_with_version(source, position, version_check)
    }

    /// Signature help in a retained JSON string at a byte offset in its host.
    pub fn embedded_signature_help_parsed_at_offset(
        &self,
        entry: &ParsedEmbeddedMolang,
        host_offset: usize,
    ) -> Option<SignatureHelp> {
        let position = embedded_position_at_offset(entry, host_offset)?;
        self.signature_help_parsed(&entry.embedded.decoded, position, &entry.parsed)
    }

    pub fn hover(&self, source: &str, position: Position) -> Option<Hover> {
        self.hover_with_version(
            source,
            position,
            definitions::VersionCheck::from_target(self.schema.target_version.as_deref()),
        )
    }

    fn hover_with_version(
        &self,
        source: &str,
        position: Position,
        version_check: definitions::VersionCheck<'_>,
    ) -> Option<Hover> {
        let offset = LineIndex::new(source).offset(source.len(), position);
        let word = builtin_word_at(source, offset)?.to_ascii_lowercase();
        let word = word
            .strip_prefix("q.")
            .map_or(word.clone(), |member| format!("query.{member}"));
        let doc = self
            .schema
            .symbols
            .get(&word)
            .cloned()
            .or_else(|| definitions::documentation_for_version(&word, version_check))?;
        Some(markdown_hover(doc))
    }

    /// Signature help for a documented math/query call at the cursor.
    pub fn signature_help(&self, source: &str, position: Position) -> Option<SignatureHelp> {
        let parsed = parse(source);
        self.signature_help_parsed(source, position, &parsed)
    }

    /// Signature help using a parser result retained by an editor document.
    pub fn signature_help_parsed(
        &self,
        source: &str,
        position: Position,
        parsed: &Parsed,
    ) -> Option<SignatureHelp> {
        let offset = parsed
            .line_index()
            .offset(source.len(), position)
            .min(source.len());
        let call_expr = innermost_call_at(parsed.expression.root(), offset)?;
        let (name, open) = match call_expr.kind() {
            MolangKind::Call { callee, .. } => {
                let MolangKind::Path(path) = callee.kind() else {
                    return None;
                };
                let (name, _) = canonical_builtin_path(path);
                let open = source[callee.span().end.min(source.len())..]
                    .find('(')
                    .map(|relative| callee.span().end + relative)?;
                (name, open)
            }
            MolangKind::MathCall { func, .. } => {
                let name = format!("math.{}", func.name());
                let open = call_expr.span().start + "math.".len() + func.name().len();
                (name, open)
            }
            _ => return None,
        };
        let version_check = definitions::VersionCheck::for_expression(
            &parsed.expression,
            self.schema.target_version.as_deref(),
        );
        let signature = definitions::signature_for_version(&name, version_check)?;
        if signature.constant {
            return None;
        }
        let label = definitions::signature_title(signature);
        let documentation = signature.documentation.to_owned();
        let parameters: Vec<_> = signature
            .parameters
            .iter()
            .map(|parameter| ParameterInformation {
                label: ParameterLabel::Simple(parameter.name.to_owned()),
                documentation: None,
            })
            .collect();
        // Nothing before the parenthesis is an argument yet.
        let active_parameter = comma_count(source.get(open + 1..offset)?) as u32;
        Some(SignatureHelp {
            signatures: vec![SignatureInformation {
                label,
                documentation: Some(Documentation::String(documentation)),
                parameters: Some(parameters),
                active_parameter: None,
            }],
            active_signature: Some(0),
            active_parameter: Some(active_parameter),
        })
    }

    pub fn document_hover(&self, document: MolangSource<'_>, position: Position) -> Option<Hover> {
        match document {
            MolangSource::Standalone { source } => self.hover(source, position),
            MolangSource::Jsonc {
                source,
                pointer_patterns,
            } => {
                let offset = LineIndex::new(source).offset(source.len(), position);
                let embedded = crate::scan_jsonc_strings(source, pointer_patterns)
                    .into_iter()
                    .find(|embedded| {
                        offset >= embedded.source_span.start && offset <= embedded.source_span.end
                    })?;
                let decoded_offset = embedded
                    .decoded_byte_spans
                    .partition_point(|span| span.end <= offset);
                self.hover(
                    &embedded.decoded,
                    LineIndex::new(&embedded.decoded).position(&embedded.decoded, decoded_offset),
                )
            }
            MolangSource::JsoncParsed { source, entries } => {
                let offset = LineIndex::new(source).offset(source.len(), position);
                let embedded = entries
                    .iter()
                    .find(|entry| entry.embedded.contains_host_offset(offset))?;
                self.embedded_hover_parsed_at_offset(embedded, offset)
            }
        }
    }

    /// Signature help for standalone or JSON-embedded Molang using the same
    /// host-to-decoded UTF-16 mapping as completion and hover.
    pub fn document_signature_help(
        &self,
        document: MolangSource<'_>,
        position: Position,
    ) -> Option<SignatureHelp> {
        match document {
            MolangSource::Standalone { source } => self.signature_help(source, position),
            MolangSource::Jsonc {
                source,
                pointer_patterns,
            } => {
                let offset = LineIndex::new(source).offset(source.len(), position);
                let embedded = crate::scan_jsonc_strings(source, pointer_patterns)
                    .into_iter()
                    .find(|embedded| {
                        offset >= embedded.source_span.start && offset <= embedded.source_span.end
                    })?;
                let decoded_offset = embedded
                    .decoded_byte_spans
                    .partition_point(|span| span.end <= offset);
                self.signature_help(
                    &embedded.decoded,
                    LineIndex::new(&embedded.decoded).position(&embedded.decoded, decoded_offset),
                )
            }
            MolangSource::JsoncParsed { source, entries } => {
                let offset = LineIndex::new(source).offset(source.len(), position);
                let embedded = entries
                    .iter()
                    .find(|entry| entry.embedded.contains_host_offset(offset))?;
                self.embedded_signature_help_parsed_at_offset(embedded, offset)
            }
        }
    }

    /// Semantic-token legend shared by standalone and host-document modes.
    pub fn semantic_tokens_legend() -> SemanticTokensLegend {
        SemanticTokensLegend {
            token_types: semantic_token_types(),
            token_modifiers: vec![SemanticTokenModifier::DECLARATION],
        }
    }

    /// Return LSP semantic tokens for a standalone Molang document.
    pub fn semantic_tokens(&self, source: &str) -> SemanticTokens {
        self.semantic_tokens_parsed(source, &parse(source))
    }

    /// Semantic tokens for a parser result retained by an editor document.
    /// The tokenizer still supplies comments and literal spans, but no second
    /// Molang parse is performed for the same document version.
    pub fn semantic_tokens_parsed(&self, source: &str, parsed: &Parsed) -> SemanticTokens {
        self.semantic_tokens_parsed_for_range(source, parsed, None)
    }

    /// Semantic tokens limited to an optional host line range.
    pub fn semantic_tokens_parsed_for_range(
        &self,
        source: &str,
        parsed: &Parsed,
        range: Option<lsp_types::Range>,
    ) -> SemanticTokens {
        if range.is_none() {
            return crate::semantic_tokens::encode_sorted_semantic_spans(
                source,
                parsed.semantic_spans(),
                parsed.line_index(),
            );
        }
        let spans =
            filter_spans_for_range(source, parsed.semantic_spans(), parsed.line_index(), range);
        crate::semantic_tokens::encode_sorted_semantic_spans(source, &spans, parsed.line_index())
    }

    /// Return semantic tokens for standalone Molang or configured embedded
    /// JSONC strings. Embedded token spans are mapped back to the host source.
    pub fn document_semantic_tokens(&self, document: MolangSource<'_>) -> SemanticTokens {
        self.document_semantic_tokens_for_range(document, None)
    }

    /// Embedded / standalone semantic tokens limited to an optional host range.
    pub(crate) fn document_semantic_tokens_for_range(
        &self,
        document: MolangSource<'_>,
        range: Option<lsp_types::Range>,
    ) -> SemanticTokens {
        match document {
            MolangSource::Standalone { source } => {
                self.semantic_tokens_parsed_for_range(source, &parse(source), range)
            }
            MolangSource::Jsonc {
                source,
                pointer_patterns,
            } => {
                let line_index = LineIndex::new(source);
                let mut spans = Vec::new();
                for embedded in crate::scan_jsonc_strings(source, pointer_patterns) {
                    if !embedded_source_intersects_range(source, &line_index, &embedded, range) {
                        continue;
                    }
                    for (span, token_type) in semantic_spans(&embedded.decoded) {
                        let host_span = embedded.source_span_for(span.range());
                        let host_span =
                            salp_syntax::Span::from_usize(host_span.start, host_span.end);
                        if range.is_none_or(|r| {
                            span_intersects_range(source, &line_index, host_span, r)
                        }) {
                            spans.push((host_span, token_type));
                        }
                    }
                }
                encode_semantic_spans(source, spans, &line_index)
            }
            MolangSource::JsoncParsed { source, entries } => self
                .document_semantic_tokens_for_entries(
                    source,
                    &LineIndex::new(source),
                    entries,
                    range,
                ),
        }
    }

    /// Semantic tokens for pre-parsed embedded JSONC strings in `entries` of
    /// `source`, whose line index is `line_index`.
    pub fn document_semantic_tokens_for_entries(
        &self,
        source: &str,
        line_index: &LineIndex,
        entries: &[ParsedEmbeddedMolang],
        range: Option<lsp_types::Range>,
    ) -> SemanticTokens {
        let mut spans = Vec::new();
        for embedded in entries {
            if !embedded_source_intersects_range(source, line_index, &embedded.embedded, range) {
                continue;
            }
            let mut emit = |host_span: Span, kind: crate::SemanticKind| {
                let host_span = salp_syntax::Span::from_usize(host_span.start, host_span.end);
                // Empty fragments carry insertion positions, not semantic tokens.
                if !host_span.is_empty()
                    && range.is_none_or(|r| span_intersects_range(source, line_index, host_span, r))
                {
                    spans.push((host_span, kind));
                }
            };
            if embedded.embedded.source_parts.is_empty() {
                for &(span, kind) in embedded.parsed.semantic_spans() {
                    emit(embedded.embedded.source_span_for(span.range()), kind);
                }
            } else {
                let mut source_ranges = embedded.embedded.source_range_cursor();
                for &(span, kind) in embedded.parsed.semantic_spans() {
                    for host_span in source_ranges.map(span.range()) {
                        emit(host_span, kind);
                    }
                }
            }
        }
        encode_semantic_spans(source, spans, line_index)
    }
}

fn embedded_position_at_offset(
    entry: &ParsedEmbeddedMolang,
    host_offset: usize,
) -> Option<Position> {
    if !entry.embedded.contains_host_offset(host_offset) {
        return None;
    }
    let decoded_offset = entry
        .embedded
        .decoded_byte_spans
        .partition_point(|span| span.end <= host_offset);
    Some(
        entry
            .parsed
            .line_index()
            .position(&entry.embedded.decoded, decoded_offset),
    )
}

fn completion_documentation(schema: &MolangSchema, label: &str) -> Option<Documentation> {
    let signature = definitions::signature_for(label, schema.target_version.as_deref());
    signature.map(|signature| {
        Documentation::MarkupContent(MarkupContent {
            kind: MarkupKind::Markdown,
            value: definitions::hover_documentation(signature),
        })
    })
}

fn completion_item(
    schema: &MolangSchema,
    label: String,
    detail: String,
    include_documentation: bool,
) -> CompletionItem {
    let signature = definitions::signature_for(&label, schema.target_version.as_deref());
    CompletionItem {
        documentation: include_documentation
            .then(|| completion_documentation(schema, &label))
            .flatten(),
        kind: Some(if label.starts_with("variable.") {
            CompletionItemKind::VARIABLE
        } else {
            CompletionItemKind::FUNCTION
        }),
        label,
        detail: signature.is_none().then_some(detail),
        ..Default::default()
    }
}

/// An unknown environment with no allow/deny policy needs no per-query work.
fn restricted_query_context(context: &crate::MolangContext) -> Option<&crate::MolangContext> {
    (context.capabilities.is_some()
        || !context.queries.deny.is_empty()
        || context
            .queries
            .allow
            .as_ref()
            .is_some_and(|allow| !allow.contains("*")))
    .then_some(context)
}

/// A render controller's Molang: it reads `Array.`, `Geometry.`, `Texture.`
/// and `Material.` besides the entity's queries and variables.
fn is_render_controller(context: &crate::MolangContext) -> bool {
    context
        .capabilities
        .as_ref()
        .is_some_and(|capabilities| capabilities.contains("render-controller"))
}

/// The render controller namespaces, which no other Molang has.
fn is_resource_namespace(label: &str) -> bool {
    let namespace = label.split('.').next().unwrap_or(label);
    ["array", "geometry", "texture", "material"]
        .iter()
        .any(|name| namespace.eq_ignore_ascii_case(name))
}

fn completion_allowed(label: &str, context: &crate::MolangContext) -> bool {
    // Catalog labels are already canonical. Only document/custom aliases need
    // expansion and case normalization before the policy can inspect them.
    if label.starts_with("query.") && !label.bytes().any(|c| c.is_ascii_uppercase()) {
        return definitions::query_allowed(label, context);
    }
    if let Some(signature) = definitions::engine_variable_label(label) {
        return definitions::engine_variable_allowed(signature, context);
    }
    let Some((namespace, member)) = label.split_once('.') else {
        return true;
    };
    if !namespace.eq_ignore_ascii_case("q") && !namespace.eq_ignore_ascii_case("query") {
        return true;
    }
    definitions::query_allowed(&format!("query.{member}").to_ascii_lowercase(), context)
}

// Context identity is valid only within the borrowed document's diagnostic pass.
// Templates are shared across fragments without retaining contexts beyond it.
type QueryContextMessages = HashMap<(usize, &'static str), salp_text::SourceDiagnostic>;

fn query_context_diagnostic(
    name: &str,
    expression: MolangNode<'_>,
    context: Option<&crate::MolangContext>,
    messages: &mut QueryContextMessages,
    diagnostics: &mut Vec<salp_text::SourceDiagnostic>,
) {
    let Some(context) = context.filter(|_| name.starts_with("query.")) else {
        return;
    };
    if let Some(signature) = definitions::signature_for(name, None) {
        if !definitions::signature_allowed(signature, context) {
            let template = messages.entry((std::ptr::from_ref(context) as usize, signature.name)).or_insert_with(|| {
                let reason = if !context.queries.allows(name) {
                    let allowed = context
                        .queries
                        .allow
                        .as_ref()
                        .map(|names| names.iter().cloned().collect::<Vec<_>>().join(", "))
                        .unwrap_or_default();
                    if allowed.is_empty() {
                        "This field does not allow this query.".to_owned()
                    } else {
                        format!("This field allows: {allowed}.")
                    }
                } else {
                    let missing = signature
                        .requires
                        .iter()
                        .filter(|required| {
                            context
                                .capabilities
                                .as_ref()
                                .is_some_and(|available| !available.contains(*required))
                        })
                        .cloned()
                        .collect::<Vec<_>>()
                        .join(", ");
                    format!("This field lacks the required capabilities: {missing}.")
                };
                builtin_diagnostic(
                    expression.span().clone(),
                    salp_text::Severity::Warning,
                    diagnostics::CODE_QUERY_CONTEXT,
                    format!("Molang query `{name}` is not available in this expression's context. {reason}"),
                    Some("Choose a query supported by this field."),
                )
            });
            let mut finding = template.clone();
            finding.range = expression.span().clone();
            diagnostics.push(finding);
        }
    }
}

fn builtin_diagnostics(
    parsed: &Parsed,
    schema: &MolangSchema,
    context: Option<&crate::MolangContext>,
    messages: &mut QueryContextMessages,
) -> Vec<salp_text::SourceDiagnostic> {
    let mut diagnostics = Vec::new();
    validate_complex_semicolon(parsed, &mut diagnostics);
    validate_builtin_expression(
        parsed.expression.root(),
        schema,
        context,
        messages,
        &mut diagnostics,
    );
    diagnostics
}

fn validate_complex_semicolon(parsed: &Parsed, diagnostics: &mut Vec<salp_text::SourceDiagnostic>) {
    let mut first_token = None;
    let mut has_complex_token = false;
    let mut last_token = None;
    for token in &parsed.tokens {
        if token.kind == crate::TokenKind::Eof {
            break;
        }
        if first_token.is_none() {
            first_token = Some(token);
        }
        if matches!(token.kind, crate::TokenKind::Eq | crate::TokenKind::Semi) {
            has_complex_token = true;
        }
        last_token = Some(token);
    }
    if let Some(first) = first_token {
        if first.kind == crate::TokenKind::Semi
            && !parsed
                .diagnostics()
                .iter()
                .any(|issue| issue.span.range() == first.span.range())
        {
            diagnostics.push(builtin_diagnostic(
                first.span.range(),
                salp_text::Severity::Error,
                diagnostics::CODE_LEADING_SEMICOLON,
                "Molang expressions cannot start with `;`".into(),
                Some("Remove the leading `;`."),
            ));
        }
    }
    if parsed.has_errors() {
        return;
    }
    if has_complex_token {
        if let Some(last) = last_token {
            if last.kind != crate::TokenKind::Semi {
                diagnostics.push(builtin_diagnostic(
                    last.span.range(),
                    salp_text::Severity::Error,
                    diagnostics::CODE_MISSING_SEMICOLON,
                    "complex Molang expressions must end with `;`".into(),
                    Some("Add a trailing `;` at the end of the expression."),
                ));
            }
        }
    }
}

fn validate_builtin_expression(
    expression: MolangNode<'_>,
    schema: &MolangSchema,
    context: Option<&crate::MolangContext>,
    messages: &mut QueryContextMessages,
    diagnostics: &mut Vec<salp_text::SourceDiagnostic>,
) {
    let mut stack = vec![(expression.id, 0u32, false)];
    while let Some((id, loop_depth, in_redirect)) = stack.pop() {
        let node = expression.ast.node(id);
        validate_builtin_node(
            node,
            schema,
            context,
            messages,
            loop_depth,
            in_redirect,
            diagnostics,
        );
        // A call validates its callee with the call's shape, rather than also
        // reporting the callee as a bare path.
        match node.kind() {
            MolangKind::Call { args, .. } => {
                stack.extend(
                    args.iter()
                        .rev()
                        .map(|arg| (arg.id, loop_depth, in_redirect)),
                );
            }
            MolangKind::Loop { count, body } => {
                stack.push((body.id, loop_depth + 1, in_redirect));
                stack.push((count.id, loop_depth, in_redirect));
            }
            MolangKind::ForEach {
                target,
                array,
                body,
            } => {
                stack.push((body.id, loop_depth + 1, in_redirect));
                stack.push((array.id, loop_depth, in_redirect));
                stack.push((target.id, loop_depth, in_redirect));
            }
            MolangKind::Redirect {
                subject,
                expression,
            } => {
                stack.push((expression.id, loop_depth, true));
                stack.push((subject.id, loop_depth, true));
            }
            _ => {
                stack.extend(
                    expression
                        .ast
                        .children(id)
                        .rev()
                        .map(|child| (child, loop_depth, in_redirect)),
                );
            }
        }
    }
}

fn unwrap_group(mut node: MolangNode<'_>) -> MolangNode<'_> {
    while let MolangKind::Group(inner) = node.kind() {
        node = inner;
    }
    node
}

fn is_resource_array_access(node: MolangNode<'_>) -> bool {
    matches!(
        unwrap_group(node).kind(),
        MolangKind::Index { base, .. }
            if matches!(
                unwrap_group(base).kind(),
                MolangKind::Path(path) if path.first() == Some("array")
            )
    )
}

fn is_valid_redirect_rhs(node: MolangNode<'_>) -> bool {
    match node.kind() {
        MolangKind::Path(path) => {
            path.len() >= 2 && matches!(path.first(), Some("v" | "variable" | "q" | "query"))
        }
        MolangKind::Call { callee, .. } => matches!(
            callee.kind(),
            MolangKind::Path(path)
                if path.len() >= 2 && matches!(path.first(), Some("q" | "query"))
        ),
        _ => false,
    }
}

fn is_numeric_constant(node: MolangNode<'_>) -> bool {
    match unwrap_group(node).kind() {
        MolangKind::Number(_) => true,
        MolangKind::Unary {
            op: crate::UnaryOp::Negate,
            value,
        } => matches!(unwrap_group(value).kind(), MolangKind::Number(_)),
        _ => false,
    }
}

fn is_sign_call(node: MolangNode<'_>) -> bool {
    matches!(
        unwrap_group(node).kind(),
        MolangKind::MathCall {
            func: MathBuiltin::Sign,
            ..
        }
    )
}

fn is_sign_or_scaled_sign(node: MolangNode<'_>) -> bool {
    let node = unwrap_group(node);
    if is_sign_call(node) {
        return true;
    }
    matches!(
        node.kind(),
        MolangKind::Binary {
            op: crate::BinaryOp::Multiply,
            left,
            right,
        } if (is_sign_call(left) && is_numeric_constant(right))
            || (is_numeric_constant(left) && is_sign_call(right))
    )
}

fn always_terminates(node: MolangNode<'_>) -> bool {
    let mut stack: smallvec::SmallVec<[MolangNode<'_>; 8]> = smallvec::smallvec![node];
    while let Some(current) = stack.pop() {
        match unwrap_group(current).kind() {
            MolangKind::Return(_) | MolangKind::Break | MolangKind::Continue => {}
            MolangKind::Ternary { yes, no, .. } => {
                if matches!(no.kind(), MolangKind::Void) {
                    return false;
                }
                stack.push(no);
                stack.push(yes);
            }
            MolangKind::Block(statements) => {
                if !statements.iter().any(always_terminates) {
                    return false;
                }
            }
            _ => return false,
        }
    }
    true
}

fn validate_builtin_node(
    expression: MolangNode<'_>,
    schema: &MolangSchema,
    context: Option<&crate::MolangContext>,
    messages: &mut QueryContextMessages,
    loop_depth: u32,
    in_redirect: bool,
    diagnostics: &mut Vec<salp_text::SourceDiagnostic>,
) {
    let version_check =
        definitions::VersionCheck::for_expression(expression.ast, schema.target_version.as_deref());
    match expression.kind() {
        MolangKind::Call { callee, args: _ } => {
            if let MolangKind::Path(path) = callee.kind() {
                let (name, namespace) = canonical_builtin_path(path);
                query_context_diagnostic(&name, callee, context, messages, diagnostics);
                if matches!(namespace, Some("math") | Some("query")) {
                    if name == "math.lerp_rotate" {
                        diagnostics.push(builtin_diagnostic(
                            callee.span().clone(),
                            salp_text::Severity::Error,
                            diagnostics::CODE_UNKNOWN_MATH,
                            "unknown Molang math function `math.lerp_rotate`; Bedrock uses `math.lerprotate`".into(),
                            Some("Replace `math.lerp_rotate` with `math.lerprotate`."),
                        ));
                    } else if let Some(signature) =
                        definitions::signature_for_version(&name, version_check)
                    {
                        validate_call(expression, signature, version_check, diagnostics);
                    } else if namespace.is_some() {
                        let unavailable_query = namespace == Some("query")
                            && version_check != definitions::VersionCheck::Unconstrained
                            && definitions::is_known_query(&name);
                        let unavailable_math = namespace == Some("math")
                            && version_check != definitions::VersionCheck::Unconstrained
                            && definitions::is_known_math(&name);
                        diagnostics.push(builtin_diagnostic(
                            callee.span().clone(),
                            if namespace == Some("math") && !unavailable_math {
                                salp_text::Severity::Error
                            } else {
                                salp_text::Severity::Warning
                            },
                            if unavailable_math {
                                diagnostics::CODE_MATH_UNAVAILABLE
                            } else if namespace == Some("math") {
                                diagnostics::CODE_UNKNOWN_MATH
                            } else if unavailable_query {
                                diagnostics::CODE_QUERY_UNAVAILABLE
                            } else {
                                diagnostics::CODE_UNKNOWN_QUERY
                            },
                            if unavailable_math {
                                format!(
                                    "Molang math function `{name}` is not available for target version {}",
                                    version_check.label().unwrap_or_default()
                                )
                            } else if unavailable_query {
                                format!(
                                    "Molang query `{name}` is not available for target version {}",
                                    version_check.label().unwrap_or_default()
                                )
                            } else {
                                format!("unknown Molang member `{name}`; check the spelling or use completion")
                            },
                            Some("Check the built-in name or choose a completion."),
                        ));
                    }
                }
            }
        }
        MolangKind::MathCall { func, args } => {
            let name = format!("math.{}", func.name());
            if let Some(signature) = definitions::signature_for_version(&name, version_check) {
                validate_math_call(
                    expression,
                    &name,
                    args,
                    signature,
                    func,
                    version_check,
                    diagnostics,
                );
            } else if version_check != definitions::VersionCheck::Unconstrained
                && definitions::is_known_math(&name)
            {
                let callee_span = expression.span().start
                    ..expression.span().start + ("math.".len() + func.name().len());
                diagnostics.push(builtin_diagnostic(
                    callee_span,
                    salp_text::Severity::Warning,
                    diagnostics::CODE_MATH_UNAVAILABLE,
                    format!(
                        "Molang math function `{name}` is not available for target version {}",
                        version_check.label().unwrap_or_default()
                    ),
                    Some("Check the built-in name or update the target version."),
                ));
            }
            for arg in args {
                if is_resource_array_access(arg) {
                    diagnostics.push(builtin_diagnostic(
                        arg.span(),
                        salp_text::Severity::Error,
                        diagnostics::CODE_RESOURCE_ARRAY_ARITHMETIC,
                        "cannot pass resource array access to a `math.*` function".into(),
                        Some("Resource arrays (`array.*`) return textures, geometries, or materials, not numbers."),
                    ));
                }
            }
        }
        MolangKind::Path(path) => {
            let (name, namespace) = canonical_builtin_path(path);
            query_context_diagnostic(&name, expression, context, messages, diagnostics);
            if !matches!(namespace, Some("math") | Some("query")) {
                return;
            }
            if name == "math.lerp_rotate" {
                diagnostics.push(builtin_diagnostic(
                    path_span(expression),
                    salp_text::Severity::Error,
                    diagnostics::CODE_UNKNOWN_MATH,
                    "unknown Molang math function `math.lerp_rotate`; Bedrock uses `math.lerprotate`".into(),
                    Some("Replace `math.lerp_rotate` with `math.lerprotate`."),
                ));
                return;
            }
            let known = definitions::signature_for_version(&name, version_check).is_some();
            if known {
                return;
            }
            let unavailable_query = namespace == Some("query")
                && version_check != definitions::VersionCheck::Unconstrained
                && definitions::is_known_query(&name);
            let unavailable_math = namespace == Some("math")
                && version_check != definitions::VersionCheck::Unconstrained
                && definitions::is_known_math(&name);
            diagnostics.push(builtin_diagnostic(
                path_span(expression),
                if namespace == Some("math") && !unavailable_math {
                    salp_text::Severity::Error
                } else {
                    salp_text::Severity::Warning
                },
                if unavailable_math {
                    diagnostics::CODE_MATH_UNAVAILABLE
                } else if namespace == Some("math") {
                    diagnostics::CODE_UNKNOWN_MATH
                } else if unavailable_query {
                    diagnostics::CODE_QUERY_UNAVAILABLE
                } else {
                    diagnostics::CODE_UNKNOWN_QUERY
                },
                if unavailable_math {
                    format!(
                        "Molang math function `{name}` is not available for target version {}",
                        version_check.label().unwrap_or_default()
                    )
                } else if unavailable_query {
                    format!(
                        "Molang query `{name}` is not available for target version {}",
                        version_check.label().unwrap_or_default()
                    )
                } else {
                    format!(
                        "unknown Molang {} `{name}`; check the spelling or use completion",
                        if namespace == Some("math") {
                            "math function"
                        } else {
                            "query"
                        }
                    )
                },
                Some("Check the built-in name or choose a completion."),
            ));
        }
        MolangKind::Binary { op, left, right } => {
            if op == crate::BinaryOp::Coalesce {
                let valid_lhs = matches!(
                    left.kind(),
                    MolangKind::Path(path)
                        if path.len() == 2
                            && matches!(
                                path.first(),
                                Some("v" | "variable" | "t" | "temp" | "c" | "context")
                            )
                );
                if !valid_lhs && !matches!(left.kind(), MolangKind::Void) {
                    diagnostics.push(builtin_diagnostic(
                        left.span(),
                        salp_text::Severity::Error,
                        diagnostics::CODE_INVALID_COALESCE,
                        "null-coalescing `??` requires a `variable.*`, `temp.*`, or `context.*` path on the left-hand side".into(),
                        Some("Use a direct `v.*`, `t.*`, or `c.*` variable before `??`."),
                    ));
                }
            }
            if matches!(
                op,
                crate::BinaryOp::Add
                    | crate::BinaryOp::Subtract
                    | crate::BinaryOp::Multiply
                    | crate::BinaryOp::Divide
            ) {
                if is_resource_array_access(left) || is_resource_array_access(right) {
                    diagnostics.push(builtin_diagnostic(
                        expression.span(),
                        salp_text::Severity::Error,
                        diagnostics::CODE_RESOURCE_ARRAY_ARITHMETIC,
                        "cannot perform arithmetic on resource array access".into(),
                        Some("Resource arrays (`array.*`) return textures, geometries, or materials, not numbers."),
                    ));
                }
                if expression.ast.version().reports_expression_errors()
                    && (is_string_expression(left, version_check)
                        || is_string_expression(right, version_check))
                {
                    diagnostics.push(builtin_diagnostic(
                        expression.span(),
                        salp_text::Severity::Error,
                        diagnostics::CODE_STRING_ARITHMETIC,
                        "cannot perform arithmetic on a string expression".into(),
                        Some("Use numeric expressions with arithmetic operators."),
                    ));
                }
            }
            if matches!(op, crate::BinaryOp::Add | crate::BinaryOp::Subtract)
                && ((is_sign_or_scaled_sign(left) && is_numeric_constant(right))
                    || (is_numeric_constant(left) && is_sign_or_scaled_sign(right)))
            {
                diagnostics.push(builtin_diagnostic(
                    expression.span(),
                    salp_text::Severity::Warning,
                    diagnostics::CODE_SIGN_POST_OP,
                    "Bedrock's Molang optimizer can miscompile `math.sign(...)` combined with a constant offset".into(),
                    Some("Store `math.sign(...)` in a temporary variable before scaling or offsetting it."),
                ));
            }
        }
        MolangKind::Unary {
            op: crate::UnaryOp::Negate,
            value,
        } => {
            if is_resource_array_access(value) {
                diagnostics.push(builtin_diagnostic(
                    expression.span(),
                    salp_text::Severity::Error,
                    diagnostics::CODE_RESOURCE_ARRAY_ARITHMETIC,
                    "cannot perform arithmetic on resource array access".into(),
                    Some("Resource arrays (`array.*`) return textures, geometries, or materials, not numbers."),
                ));
            }
            if expression.ast.version().reports_expression_errors()
                && is_string_expression(value, version_check)
            {
                diagnostics.push(builtin_diagnostic(
                    expression.span(),
                    salp_text::Severity::Error,
                    diagnostics::CODE_STRING_ARITHMETIC,
                    "cannot perform arithmetic on a string expression".into(),
                    Some("Use numeric expressions with arithmetic operators."),
                ));
            }
        }
        MolangKind::Redirect {
            expression: rhs, ..
        } => {
            if in_redirect {
                diagnostics.push(builtin_diagnostic(
                    expression.span(),
                    salp_text::Severity::Error,
                    diagnostics::CODE_INVALID_REDIRECT,
                    "nested entity pointer `->` is not supported in Bedrock Molang".into(),
                    Some("Avoid chaining `->` operators."),
                ));
            } else if !matches!(rhs.kind(), MolangKind::Void | MolangKind::Redirect { .. })
                && !is_valid_redirect_rhs(rhs)
            {
                diagnostics.push(builtin_diagnostic(
                    rhs.span(),
                    salp_text::Severity::Error,
                    diagnostics::CODE_INVALID_REDIRECT,
                    "right-hand side of `->` must be a `variable.*` or `query.*` expression".into(),
                    Some("Access a `v.*` variable or `q.*` query after `->`."),
                ));
            }
        }
        MolangKind::Assign { target, .. } => {
            let target_node = unwrap_group(target);
            match target_node.kind() {
                MolangKind::Redirect { .. } => {
                    diagnostics.push(builtin_diagnostic(
                        target.span(),
                        salp_text::Severity::Error,
                        diagnostics::CODE_INVALID_REDIRECT,
                        "cannot assign through an entity pointer `->`".into(),
                        Some("Entity pointers (`->`) are read-only."),
                    ));
                }
                MolangKind::Path(path)
                    if matches!(path.first(), Some("t" | "temp")) && path.len() > 2 =>
                {
                    diagnostics.push(builtin_diagnostic(
                        target.span(),
                        salp_text::Severity::Error,
                        diagnostics::CODE_INVALID_ASSIGNMENT,
                        format!(
                            "cannot assign to struct member `{}` on a temporary variable",
                            path.join(".")
                        ),
                        Some("Use a `variable.*` struct or a flat `temp.*` variable instead."),
                    ));
                }
                MolangKind::Member { base, .. }
                    if matches!(
                        unwrap_group(base).kind(),
                        MolangKind::Path(path) if matches!(path.first(), Some("t" | "temp"))
                    ) =>
                {
                    diagnostics.push(builtin_diagnostic(
                        target.span(),
                        salp_text::Severity::Error,
                        diagnostics::CODE_INVALID_ASSIGNMENT,
                        "cannot assign to a struct member on a temporary variable".into(),
                        Some("Use a `variable.*` struct or a flat `temp.*` variable instead."),
                    ));
                }
                _ => {}
            }
        }
        MolangKind::Break if loop_depth == 0 => {
            diagnostics.push(builtin_diagnostic(
                expression.span(),
                salp_text::Severity::Error,
                diagnostics::CODE_INVALID_LOOP_CONTROL,
                "`break` can only be used inside a `loop` or `for_each`".into(),
                Some("Remove `break` or move it inside a `loop(...)` or `for_each(...)` body."),
            ));
        }
        MolangKind::Continue if loop_depth == 0 => {
            diagnostics.push(builtin_diagnostic(
                expression.span(),
                salp_text::Severity::Error,
                diagnostics::CODE_INVALID_LOOP_CONTROL,
                "`continue` can only be used inside a `loop` or `for_each`".into(),
                Some("Remove `continue` or move it inside a `loop(...)` or `for_each(...)` body."),
            ));
        }
        MolangKind::Block(statements) => {
            for (index, statement) in statements.iter().enumerate() {
                if always_terminates(statement) && index + 1 < statements.len() {
                    let first = statements.get(index + 1).unwrap();
                    let last = statements.last().unwrap();
                    diagnostics.push(builtin_diagnostic(
                        first.span().start..last.span().end,
                        salp_text::Severity::Warning,
                        diagnostics::CODE_UNREACHABLE_STATEMENT,
                        "unreachable statement after `break`, `continue`, or `return`".into(),
                        Some("Remove the unreachable statement(s) or move them before the exit."),
                    ));
                    break;
                }
            }
        }
        _ => {}
    }
}

fn canonical_builtin_path(path: crate::ast::Path<'_>) -> (String, Option<&str>) {
    let namespace = match path.first() {
        Some(name) if name.eq_ignore_ascii_case("q") || name.eq_ignore_ascii_case("query") => {
            Some("query")
        }
        Some(name) if name.eq_ignore_ascii_case("math") => Some("math"),
        namespace => namespace,
    };
    let mut canonical = String::new();
    if let Some(namespace) = namespace {
        canonical.push_str(namespace);
    }
    for segment in path.iter().skip(1) {
        canonical.push('.');
        canonical.push_str(&segment.to_ascii_lowercase());
    }
    (canonical, namespace)
}

fn validate_call(
    call: MolangNode<'_>,
    signature: &definitions::Signature,
    version_check: definitions::VersionCheck<'_>,
    diagnostics: &mut Vec<salp_text::SourceDiagnostic>,
) {
    let MolangKind::Call { callee, args } = call.kind() else {
        return;
    };
    let MolangKind::Path(path) = callee.kind() else {
        return;
    };
    let (builtin_name, _) = canonical_builtin_path(path);
    if signature.constant {
        diagnostics.push(builtin_diagnostic(
            callee.span().clone(),
            salp_text::Severity::Error,
            diagnostics::CODE_CONSTANT_CALL,
            format!(
                "{} is a value-style built-in; remove the parentheses",
                builtin_name
            ),
            Some("This built-in is used as `name`, not `name()`."),
        ));
        return;
    }
    let min = signature.minimum_arguments;
    let max = if signature.variadic {
        None
    } else {
        Some(signature.parameters.len())
    };
    if args.len() < min {
        let missing = min - args.len();
        diagnostics.push(builtin_diagnostic(
            call_argument_list_span(call, callee),
            salp_text::Severity::Error,
            diagnostics::CODE_MISSING_ARGUMENT,
            format!(
                "`{}` expects {}, but {} provided; add {}",
                builtin_name,
                expected_arguments(min, max),
                count_arguments(args.len()),
                count_arguments(missing)
            ),
            Some("Add the missing argument(s) shown in signature help."),
        ));
    } else if let Some(max) = max.filter(|max| args.len() > *max) {
        let first_extra = max;
        diagnostics.push(builtin_diagnostic(
            args.get(first_extra).unwrap().span().start
                ..args
                    .last()
                    .map_or(args.get(first_extra).unwrap().span().end, |arg| {
                        arg.span().end
                    }),
            salp_text::Severity::Error,
            diagnostics::CODE_UNEXPECTED_ARGUMENT,
            format!(
                "`{}` expects {}, but {} provided; remove {}",
                builtin_name,
                expected_arguments(min, Some(max)),
                count_arguments(args.len()),
                count_arguments(args.len() - first_extra)
            ),
            Some("Remove the highlighted extra argument(s)."),
        ));
    }
    for (index, argument) in args.iter().enumerate() {
        let Some(parameter) = signature.parameters.get(index).or_else(|| {
            signature
                .variadic
                .then(|| signature.parameters.last())
                .flatten()
        }) else {
            continue;
        };
        if let Some(actual) = incompatible_kinds(argument, version_check, parameter.kind) {
            diagnostics.push(builtin_diagnostic(
                argument.span().clone(),
                salp_text::Severity::Error,
                diagnostics::CODE_ARGUMENT_TYPE,
                format!(
                    "argument `{}` of `{}` must be {}, but this expression is {}",
                    parameter.name,
                    builtin_name,
                    parameter.kind.name(),
                    actual,
                ),
                Some("Use an expression with the expected value type."),
            ));
        }
    }
}

fn math_call_argument_list_span(call: MolangNode<'_>, func: MathBuiltin) -> Span {
    let open = call.span().start + ("math.".len() + func.name().len());
    open..call.span().end
}

#[allow(clippy::too_many_arguments)]
fn validate_math_call(
    call: MolangNode<'_>,
    builtin_name: &str,
    args: crate::ast::MolangList<'_>,
    signature: &definitions::Signature,
    func: MathBuiltin,
    version_check: definitions::VersionCheck<'_>,
    diagnostics: &mut Vec<salp_text::SourceDiagnostic>,
) {
    let callee_span = call.span().start..call.span().start + ("math.".len() + func.name().len());
    if signature.constant {
        diagnostics.push(builtin_diagnostic(
            callee_span,
            salp_text::Severity::Error,
            diagnostics::CODE_CONSTANT_CALL,
            format!("{builtin_name} is a value-style built-in; remove the parentheses"),
            Some("This built-in is used as `name`, not `name()`."),
        ));
        return;
    }
    let min = signature.minimum_arguments;
    let max = if signature.variadic {
        None
    } else {
        Some(signature.parameters.len())
    };
    if args.len() < min {
        let missing = min - args.len();
        diagnostics.push(builtin_diagnostic(
            math_call_argument_list_span(call, func),
            salp_text::Severity::Error,
            diagnostics::CODE_MISSING_ARGUMENT,
            format!(
                "`{builtin_name}` expects {}, but {} provided; add {}",
                expected_arguments(min, max),
                count_arguments(args.len()),
                count_arguments(missing)
            ),
            Some("Add the missing argument(s) shown in signature help."),
        ));
    } else if let Some(max) = max.filter(|max| args.len() > *max) {
        let first_extra = max;
        diagnostics.push(builtin_diagnostic(
            args.get(first_extra).unwrap().span().start
                ..args
                    .last()
                    .map_or(args.get(first_extra).unwrap().span().end, |arg| {
                        arg.span().end
                    }),
            salp_text::Severity::Error,
            diagnostics::CODE_UNEXPECTED_ARGUMENT,
            format!(
                "`{builtin_name}` expects {}, but {} provided; remove {}",
                expected_arguments(min, Some(max)),
                count_arguments(args.len()),
                count_arguments(args.len() - first_extra)
            ),
            Some("Remove the highlighted extra argument(s)."),
        ));
    }
    for (index, argument) in args.iter().enumerate() {
        let Some(parameter) = signature.parameters.get(index).or_else(|| {
            signature
                .variadic
                .then(|| signature.parameters.last())
                .flatten()
        }) else {
            continue;
        };
        if let Some(actual) = incompatible_kinds(argument, version_check, parameter.kind) {
            diagnostics.push(builtin_diagnostic(
                argument.span().clone(),
                salp_text::Severity::Error,
                diagnostics::CODE_ARGUMENT_TYPE,
                format!(
                    "argument `{}` of `{builtin_name}` must be {}, but this expression is {}",
                    parameter.name,
                    parameter.kind.name(),
                    actual,
                ),
                Some("Use an expression with the expected value type."),
            ));
        }
    }
}

fn is_string_expression(
    expression: MolangNode<'_>,
    version_check: definitions::VersionCheck<'_>,
) -> bool {
    incompatible_kinds(expression, version_check, definitions::ValueKind::Number).as_deref()
        == Some("string")
}

fn signature_for_expression(
    expression: MolangNode<'_>,
    version_check: definitions::VersionCheck<'_>,
) -> Option<&'static definitions::Signature> {
    if let MolangKind::Path(path) = expression.kind() {
        let (name, _) = canonical_builtin_path(path);
        definitions::signature_for_version(&name, version_check)
    } else {
        None
    }
}

/// Report a type mismatch only if every possible result is incompatible.
fn incompatible_kinds(
    mut expression: MolangNode<'_>,
    version_check: definitions::VersionCheck<'_>,
    expected: definitions::ValueKind,
) -> Option<String> {
    let mut alternatives = smallvec::SmallVec::<[MolangNode<'_>; 4]>::new();
    let mut kinds = smallvec::SmallVec::<[&str; 3]>::new();
    loop {
        let kind = match expression.kind() {
            MolangKind::Number(_) | MolangKind::Void => Some(definitions::ValueKind::Number),
            MolangKind::String(_) => Some(definitions::ValueKind::String),
            MolangKind::Array(_) => Some(definitions::ValueKind::Array),
            MolangKind::Unary { .. } => Some(definitions::ValueKind::Number),
            MolangKind::Group(value)
            | MolangKind::Return(value)
            | MolangKind::Postfix { value, .. } => {
                expression = value;
                continue;
            }
            // Every statically known value kind is non-null. If the left
            // side is unknown we cannot rule out a compatible result.
            MolangKind::Binary {
                op: crate::BinaryOp::Coalesce,
                left,
                ..
            } => {
                expression = left;
                continue;
            }
            MolangKind::Ternary { yes, no, .. } => {
                alternatives.push(no);
                expression = yes;
                continue;
            }
            MolangKind::Binary { .. } | MolangKind::Assign { .. } => {
                Some(definitions::ValueKind::Number)
            }
            MolangKind::Call { callee, .. } => signature_for_expression(callee, version_check)
                .map(|signature| signature.return_kind),
            MolangKind::MathCall { func, .. } => {
                let name = format!("math.{}", func.name());
                definitions::signature_for_version(&name, version_check)
                    .map(|signature| signature.return_kind)
            }
            _ => None,
        }?;
        if expected.accepts(kind) || kind.accepts(expected) {
            return None;
        }
        if !kinds.contains(&kind.name()) {
            kinds.push(kind.name());
        }
        let Some(next) = alternatives.pop() else {
            return Some(kinds.join(" or "));
        };
        expression = next;
    }
}

fn path_span(expression: MolangNode<'_>) -> Span {
    expression.span().clone()
}

fn builtin_diagnostic(
    span: Span,
    severity: salp_text::Severity,
    code: &'static str,
    message: String,
    help: Option<&'static str>,
) -> salp_text::SourceDiagnostic {
    salp_text::SourceDiagnostic {
        range: span,
        severity,
        code: Some(code.into()),
        source: Some("salp-molang".into()),
        message: diagnostics::display_message(message, help),
        help: help.map(Cow::from),
        undeclared: None,
    }
}

fn count_arguments(count: usize) -> String {
    match count {
        1 => "1 argument".into(),
        count => format!("{count} arguments"),
    }
}

fn expected_arguments(min: usize, max: Option<usize>) -> String {
    match max {
        Some(max) if min == max => count_arguments(min),
        Some(max) => format!("{} to {}", count_arguments(min), count_arguments(max)),
        None => format!("at least {}", count_arguments(min)),
    }
}

fn call_argument_list_span(call: MolangNode<'_>, callee: MolangNode<'_>) -> Span {
    callee.span().end..call.span().end.max(callee.span().end)
}

fn innermost_call_at(expression: MolangNode<'_>, offset: usize) -> Option<MolangNode<'_>> {
    let mut best = None;
    let mut stack = vec![expression];
    while let Some(expression) = stack.pop() {
        if offset < expression.span().start || offset > expression.span().end {
            continue;
        }
        let start = match expression.kind() {
            MolangKind::Call { callee, .. } => Some(callee.span().end),
            MolangKind::MathCall { func, .. } => {
                Some(math_call_argument_list_span(expression, func).start + 1)
            }
            _ => None,
        };
        if start.is_some_and(|start| offset >= start) {
            best = Some(expression);
        }
        let children = expression.ast.children(expression.id);
        stack.extend(children.rev().map(|id| expression.ast.node(id)));
    }
    best
}

fn comma_count(source: &str) -> usize {
    let mut depth = 0usize;
    let mut count = 0usize;
    let mut string = false;
    for character in source.chars() {
        match character {
            '\'' => string = !string,
            '(' | '[' | '{' if !string => depth += 1,
            ')' | ']' | '}' if !string => depth = depth.saturating_sub(1),
            ',' if !string && depth == 0 => count += 1,
            _ => {}
        }
    }
    count
}

/// Expand a leading short namespace (`q.anim` -> `query.anim`).
fn expand_short_namespace(path: &str) -> String {
    let Some((head, tail)) = path.split_once('.') else {
        return path.to_owned();
    };
    let long = match head.to_ascii_lowercase().as_str() {
        "q" => "query",
        "v" => "variable",
        "t" => "temp",
        "c" => "context",
        _ => return path.to_owned(),
    };
    format!("{long}.{tail}")
}

fn collect_paths(expr: MolangNode<'_>, out: &mut BTreeMap<String, String>) {
    let mut stack = vec![expr.id];
    while let Some(id) = stack.pop() {
        if let MolangKind::Path(path) = expr.ast.node(id).kind() {
            out.entry(path.join("."))
                .or_insert_with(|| "Referenced in this document".into());
        }
        stack.extend(expr.ast.children(id).rev());
    }
}
fn markdown_hover(value: String) -> Hover {
    Hover {
        contents: HoverContents::Markup(MarkupContent {
            kind: MarkupKind::Markdown,
            value,
        }),
        range: None,
    }
}

/// Return the complete qualified Molang identifier at an LSP cursor position.
///
/// Hover requests typically point at the middle of a word, unlike completion
/// requests where only the prefix to the left of the cursor is relevant.
fn builtin_word_at(source: &str, offset: usize) -> Option<&str> {
    let offset = offset.min(source.len());
    let is_identifier =
        |character: char| character.is_ascii_alphanumeric() || character == '.' || character == '_';
    let start = source[..offset]
        .char_indices()
        .rev()
        .find_map(|(index, character)| {
            (!is_identifier(character)).then_some(index + character.len_utf8())
        })
        .unwrap_or(0);
    let end = source[offset..]
        .char_indices()
        .find_map(|(index, character)| (!is_identifier(character)).then_some(offset + index))
        .unwrap_or(source.len());
    (start < end).then_some(&source[start..end])
}

fn embedded_code(code: Option<Cow<'static, str>>) -> Option<Cow<'static, str>> {
    code.map(|code| {
        format!(
            "salp::molang::embedded::{}",
            code.strip_prefix("salp::molang::").unwrap_or(&code)
        )
        .into()
    })
}

fn findings_to_lsp(
    source: &str,
    findings: Vec<salp_text::SourceDiagnostic>,
) -> Vec<lsp_types::Diagnostic> {
    let lines = LineIndex::new(source);
    findings
        .into_iter()
        .map(|finding| {
            let mut diagnostic = finding.to_lsp(source, &lines);
            diagnostic.data = finding.help.map(|help| serde_json::json!({ "help": help }));
            diagnostic
        })
        .collect()
}
