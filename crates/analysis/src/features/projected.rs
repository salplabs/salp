//! Catalog and editor features for contributed semantic projections.
use super::{CompletionRequest, LanguageFeatures};
use crate::documents::{byte_range_with_index, uri_path_string, Document, DocumentSnapshot};
use crate::{Analysis, Finding, FindingContext, Severity};
use lsp_types::{
    CodeAction, CodeActionKind, CodeActionOrCommand, CompletionItem, CompletionItemKind,
    Diagnostic, DocumentChanges, DocumentSymbol, FoldingRange, FoldingRangeKind, Hover,
    HoverContents, MarkupContent, MarkupKind, OneOf, OptionalVersionedTextDocumentIdentifier,
    Position, SymbolKind, TextDocumentEdit, TextEdit, WorkspaceEdit,
};
use salp_bedrock_catalog::{BedrockCatalog, BedrockCompletionTarget};
use salp_extension_host::{Candidate, CompletionKind, PathSegment, QuickFixKind, QuickFixRequest};
use salp_json::{JsonDocument, JsonKind, JsonNode, JsonPathSegment, TransformerComment};
use serde_json::Value;

pub(super) struct Projected;

fn definition<'a>(
    catalog: &'a BedrockCatalog,
    output: &str,
    document: &JsonDocument,
) -> Option<&'a str> {
    catalog.classify_projected(output, document.root())
}
fn documentation(text: &str) -> Option<lsp_types::Documentation> {
    (!text.is_empty()).then(|| {
        lsp_types::Documentation::MarkupContent(MarkupContent {
            kind: MarkupKind::Markdown,
            value: text.into(),
        })
    })
}
fn walk<'a>(
    node: JsonNode<'a>,
    path: &mut Vec<JsonPathSegment>,
    visit: &mut impl FnMut(JsonNode<'a>, &[JsonPathSegment]),
) {
    visit(node, path);
    if let Some(object) = node.as_object() {
        for member in object.written_members() {
            path.push(JsonPathSegment::Property(member.key.as_str().into()));
            walk(member.value, path, visit);
            path.pop();
        }
    } else if let Some(array) = node.as_array() {
        for (index, child) in array.iter().enumerate() {
            path.push(JsonPathSegment::ArrayIndex(index));
            walk(child, path, visit);
            path.pop();
        }
    }
}

/// Whether text inserted at `offset` would end up inside a key or a scalar.
/// Those can span lines, where a comment line would become part of the value.
pub(crate) fn splits_scalar(document: &JsonDocument, offset: usize) -> bool {
    let inside = |range: std::ops::Range<usize>| range.start < offset && offset < range.end;
    let mut split = false;
    if let Some(root) = document.root() {
        walk(root, &mut Vec::new(), &mut |node, _| {
            split |= match node.kind() {
                JsonKind::Object => node.as_object().is_some_and(|object| {
                    object
                        .written_members()
                        .any(|member| inside(member.key.span().range()))
                }),
                JsonKind::Array => false,
                _ => inside(node.span().range()),
            };
        });
    }
    split
}

impl LanguageFeatures for Projected {
    fn code_actions(
        &self,
        analysis: &Analysis,
        document: &Document,
        diagnostics: &[Diagnostic],
    ) -> Vec<CodeActionOrCommand> {
        if diagnostics.is_empty()
            || !document
                .effective_snapshot()
                .extension_language()
                .is_some_and(|language| language.contribution.quick_fixes)
        {
            return Vec::new();
        }
        let Some((_, file)) = analysis.findings_at(&document.uri, Some(document.version)) else {
            return Vec::new();
        };
        code_actions(document, &file.findings, diagnostics)
    }

    fn completion(
        &self,
        analysis: &Analysis,
        request: &CompletionRequest<'_>,
    ) -> (Vec<CompletionItem>, bool) {
        let none = (Vec::new(), false);
        let snapshot = request.document.effective_snapshot();
        let (Some(language), Some(projected)) =
            (snapshot.extension_language(), snapshot.projected())
        else {
            return none;
        };
        let document = &projected.projection.document;
        let source = &snapshot.source;
        let offset = snapshot.position_to_offset(source, request.position);
        if projected
            .projection
            .transformer_header
            .iter()
            .any(|span| span.start as usize <= offset && offset <= span.end as usize)
        {
            if let Some((header, comment)) =
                TransformerComment::from_lines(source, &projected.projection.transformer_header)
            {
                let context = analysis.completion_validation_context(
                    request.uri,
                    source,
                    request.document.version,
                    snapshot,
                );
                if let Some(items) = crate::transformer::completions_in(
                    &header,
                    offset,
                    analysis,
                    &snapshot.line_index,
                    request.include_documentation,
                    comment,
                    analysis
                        .bedrock
                        .as_ref()
                        .map(|catalog| (catalog, context.as_ref())),
                ) {
                    return (items, false);
                }
            }
        }
        let Ok(Some(slot)) = language.module.complete(source, offset) else {
            return none;
        };
        let Some(catalog) = analysis.bedrock.as_ref() else {
            return none;
        };
        let output = language.output_path(&uri_path_string(request.uri));
        let Some(definition) = definition(catalog, &output, document) else {
            return none;
        };
        let index = analysis.project_index_handle(request.uri);
        let context = crate::queries::validation_context_for_parsed(
            catalog,
            index.as_deref(),
            &output,
            "",
            document.root(),
        );
        let Ok(schema) = catalog.resolve_schema(definition, Some(&context)) else {
            return none;
        };
        let path: Vec<JsonPathSegment> = slot
            .path
            .iter()
            .map(|segment| match segment {
                PathSegment::Key(key) => JsonPathSegment::Property(key.as_str().into()),
                PathSegment::Index(index) => JsonPathSegment::ArrayIndex(*index),
            })
            .collect();
        let prefix = source
            .get(slot.range.start..offset.max(slot.range.start))
            .unwrap_or_default()
            .trim_start_matches(['"', '\'']);
        let query = salp_json::FuzzyQuery::new(prefix);
        let limit = if request.pages_results() {
            512
        } else {
            usize::MAX
        };
        // Labels, kinds, details and documentation, then candidates to format.
        let mut entries = Vec::new();
        let mut candidates: Vec<(Option<String>, String)> = Vec::new();
        let mut incomplete = false;
        let kinds: &[_] = match slot.kind {
            CompletionKind::PropertyOrValue => &[CompletionKind::Value, CompletionKind::Property],
            _ => std::slice::from_ref(&slot.kind),
        };
        for kind in kinds {
            match kind {
                CompletionKind::Property => {
                    let Ok(properties) =
                        schema.completion_properties(&path, document.root(), |name| {
                            query.score(name).is_some()
                        })
                    else {
                        continue;
                    };
                    let mut properties = properties
                        .into_iter()
                        .filter(|property| !property.do_not_suggest)
                        .filter_map(|property| Some((query.score(&property.name)?, property)))
                        .collect::<Vec<_>>();
                    properties.sort_by_key(|(score, _)| std::cmp::Reverse(*score));
                    let parent = document.root().and_then(|root| node_at_path(root, &path));
                    for (_, property) in properties {
                        let name = &property.name;
                        if parent.and_then(|node| node.get(name)).is_some() && *name != prefix {
                            continue;
                        }
                        if entries.len() == limit {
                            incomplete = true;
                            break;
                        }
                        let starter = property
                            .default
                            .clone()
                            .or_else(|| {
                                property
                                    .value_options
                                    .first()
                                    .map(|option| option.value.clone())
                            })
                            .unwrap_or_else(|| match property.types.first().map(String::as_str) {
                                Some("object") => serde_json::json!({}),
                                Some("array") => serde_json::json!([]),
                                Some("boolean") => Value::Bool(false),
                                Some("number" | "integer") => serde_json::json!(0),
                                Some("string") => Value::String(String::new()),
                                _ => Value::Null,
                            });
                        let markdown = property
                            .markdown_description
                            .as_deref()
                            .or(property.description.as_deref())
                            .unwrap_or_default();
                        entries.push((
                            name.clone(),
                            CompletionItemKind::PROPERTY,
                            property.title.clone(),
                            markdown.to_owned(),
                        ));
                        candidates.push((Some(name.clone()), starter.to_string()));
                    }
                }
                CompletionKind::Value => {
                    let Ok(values) = schema.value_completions(
                        &path,
                        document.root(),
                        prefix,
                        limit - entries.len(),
                    ) else {
                        continue;
                    };
                    incomplete |= values.has_more;
                    let mut options = values.options;
                    if options.is_empty() {
                        for (value, kind) in [
                            (Value::Bool(true), "boolean"),
                            (Value::Bool(false), "boolean"),
                            (Value::Null, "null"),
                        ] {
                            if values.types.iter().any(|ty| ty == kind)
                                && query.score(&value.to_string()).is_some()
                            {
                                options.push(salp_bedrock_catalog::BedrockSchemaValue {
                                    value,
                                    description: None,
                                });
                            }
                        }
                    }
                    for option in options {
                        if entries.len() == limit {
                            incomplete = true;
                            break;
                        }
                        let label = option
                            .value
                            .as_str()
                            .map_or_else(|| option.value.to_string(), str::to_owned);
                        entries.push((
                            label,
                            CompletionItemKind::VALUE,
                            None,
                            option.description.unwrap_or_default(),
                        ));
                        candidates.push((None, option.value.to_string()));
                    }
                }
                CompletionKind::PropertyOrValue => unreachable!("expanded above"),
            }
        }
        let candidates: Vec<_> = candidates
            .iter()
            .map(|(key, value)| Candidate {
                key: key.as_deref(),
                value,
            })
            .collect();
        let Ok(edits) = language.module.completion_edits(&slot, &candidates) else {
            return none;
        };
        let range = byte_range_with_index(source, slot.range.clone(), &snapshot.line_index);
        let items = entries
            .into_iter()
            .zip(edits)
            .filter_map(|((label, kind, detail, markdown), edit)| {
                let edit = edit?;
                let insert_text_mode = edit.cursor.map(|_| lsp_types::InsertTextMode::AS_IS);
                let (new_text, insert_text_format) = match edit.cursor {
                    Some(cursor) if cursor != edit.text.len() => {
                        let (before, after) = edit.text.split_at(cursor);
                        (
                            format!("{}$0{}", snippet_literal(before), snippet_literal(after)),
                            Some(lsp_types::InsertTextFormat::SNIPPET),
                        )
                    }
                    _ => (edit.text, None),
                };
                Some(CompletionItem {
                    label,
                    kind: Some(kind),
                    detail,
                    documentation: request
                        .include_documentation
                        .then(|| documentation(&markdown))
                        .flatten(),
                    text_edit: Some(lsp_types::CompletionTextEdit::Edit(TextEdit {
                        range,
                        new_text,
                    })),
                    insert_text_format,
                    insert_text_mode,
                    ..Default::default()
                })
            })
            .collect();
        (items, incomplete)
    }

    fn hover(&self, analysis: &Analysis, document: &Document, position: Position) -> Option<Hover> {
        let snapshot = document.effective_snapshot();
        let language = snapshot.extension_language()?;
        let projected = snapshot.projected()?;
        let parsed = &projected.projection.document;
        let offset = snapshot.position_to_offset(&snapshot.source, position);
        if let Some((header, comment)) = TransformerComment::from_lines(
            &snapshot.source,
            &projected.projection.transformer_header,
        ) {
            if let Some(hover) = crate::transformer::transformer_hover_in(
                &header,
                position,
                &analysis.transformers,
                &snapshot.line_index,
                comment,
            ) {
                return Some(hover);
            }
        }
        let mut found = None;
        walk(parsed.root()?, &mut Vec::new(), &mut |node, path| {
            if let Some(object) = node.as_object() {
                for member in object.written_members() {
                    if member.key.span().range().contains(&offset)
                        || member.value.span().range().contains(&offset)
                    {
                        found = Some((
                            path.to_vec(),
                            member.key.as_str().to_owned(),
                            member.key.span().range(),
                        ));
                    }
                }
            }
        });
        let (path, name, range) = found?;
        let catalog = analysis.bedrock.as_ref()?;
        let schema = catalog
            .resolve_schema(
                definition(
                    catalog,
                    &language.output_path(&uri_path_string(&document.uri)),
                    parsed,
                )?,
                None,
            )
            .ok()?;
        let card = schema
            .completion_documentation(
                &path,
                parsed.root(),
                &BedrockCompletionTarget::Property {
                    name: name.clone(),
                    include_values: true,
                },
            )
            .ok()??;
        let value = salp_bedrock_catalog::format_property_card(
            &name,
            card.detail.as_deref(),
            card.documentation.as_deref(),
            &card.allowed_values,
        );
        Some(Hover {
            contents: HoverContents::Markup(MarkupContent {
                kind: MarkupKind::Markdown,
                value,
            }),
            range: Some(byte_range_with_index(
                &snapshot.source,
                range,
                &snapshot.line_index,
            )),
        })
    }
    fn renames_word_at(&self, _document: &Document, _offset: usize) -> bool {
        false
    }
}

pub(crate) fn code_actions(
    document: &Document,
    findings: &[Finding],
    diagnostics: &[Diagnostic],
) -> Vec<CodeActionOrCommand> {
    let snapshot = document.effective_snapshot();
    let Some(language) = snapshot
        .extension_language()
        .filter(|language| language.contribution.quick_fixes)
    else {
        return Vec::new();
    };
    let Ok(uri) = document.uri.parse::<lsp_types::Uri>() else {
        return Vec::new();
    };
    let source = &snapshot.source;
    let lines = &snapshot.line_index;
    let syntax_rule = language.syntax_rule();
    findings
        .iter()
        .filter_map(|finding| {
            let kind = if finding.rule == syntax_rule {
                QuickFixKind::Syntax
            } else if finding.context.accepts_string {
                QuickFixKind::ExpectedString
            } else {
                return None;
            };
            let diagnostic = finding.to_lsp(source, lines);
            diagnostics
                .iter()
                .any(|requested| {
                    crate::diagnostics::diagnostic_matches(finding, &diagnostic, requested)
                })
                .then_some((finding, kind, diagnostic))
        })
        .take(16)
        .filter_map(|(finding, kind, diagnostic)| {
            let fix = language.quick_fix(
                source,
                QuickFixRequest {
                    kind,
                    message: &finding.message,
                    range: finding.range.clone(),
                },
            )?;
            Some(CodeActionOrCommand::CodeAction(CodeAction {
                title: fix.title,
                kind: Some(CodeActionKind::QUICKFIX),
                diagnostics: Some(vec![diagnostic]),
                edit: Some(WorkspaceEdit {
                    document_changes: Some(DocumentChanges::Edits(vec![TextDocumentEdit {
                        text_document: OptionalVersionedTextDocumentIdentifier {
                            uri: uri.clone(),
                            version: Some(document.version),
                        },
                        edits: vec![OneOf::Left(TextEdit::new(
                            lines.byte_range_to_lsp(source, fix.range),
                            fix.text,
                        ))],
                    }])),
                    ..Default::default()
                }),
                ..Default::default()
            }))
        })
        .collect()
}

fn snippet_literal(text: &str) -> String {
    text.replace('\\', "\\\\")
        .replace('$', "\\$")
        .replace('}', "\\}")
}

fn node_at_path<'a>(mut root: JsonNode<'a>, path: &[JsonPathSegment]) -> Option<JsonNode<'a>> {
    for segment in path {
        root = match segment {
            JsonPathSegment::Property(name) => root.get(name)?,
            JsonPathSegment::ArrayIndex(index) => root.at(*index)?,
        };
    }
    Some(root)
}

pub(crate) fn findings(
    uri: &str,
    snapshot: &DocumentSnapshot,
    catalog: Option<&BedrockCatalog>,
    index: Option<&salp_bedrock::BedrockProjectIndex>,
    transformers: &[crate::transformer::TransformerInfo],
) -> Vec<Finding> {
    let Some(language) = snapshot.extension_language() else {
        return Vec::new();
    };
    let rule = language.syntax_rule();
    let Some(projected) = snapshot.projected() else {
        return snapshot
            .projection_error()
            .map(|error| Finding {
                rule: rule.clone(),
                code: Some(rule.clone()),
                source: Some("salp".into()),
                message: error.into(),
                severity: Severity::Error,
                ..Default::default()
            })
            .into_iter()
            .collect();
    };
    let mut findings: Vec<_> = projected
        .projection
        .issues
        .iter()
        .map(|issue| Finding {
            severity: match issue.severity {
                salp_json::Severity::Error => Severity::Error,
                salp_json::Severity::Warning => Severity::Warning,
            },
            range: issue.span.range(),
            message: issue.message.clone(),
            rule: rule.clone(),
            code: Some(rule.clone()),
            source: Some("salp".into()),
            ..Default::default()
        })
        .collect();
    if let Some((header, comment)) =
        TransformerComment::from_lines(&snapshot.source, &projected.projection.transformer_header)
    {
        findings.extend(crate::transformer::transformer_findings_in(
            &header,
            transformers,
            comment,
        ));
    }
    let document = &projected.projection.document;
    // The build fails on a key the guest emitted twice; show the ones the
    // guest did not report itself.
    for issue in document.issues() {
        let range = issue.span.range();
        if !findings.iter().any(|finding| finding.range == range) {
            findings.push(Finding {
                severity: Severity::Error,
                range,
                // A builder reports only keys given twice.
                message: "duplicate key".into(),
                rule: rule.clone(),
                code: Some(rule.clone()),
                source: Some("salp".into()),
                ..Default::default()
            });
        }
    }
    let Some(catalog) = catalog else {
        return findings;
    };
    let output = language.output_path(&uri_path_string(uri));
    let Some(definition) = definition(catalog, &output, document) else {
        return findings;
    };
    let context =
        crate::queries::validation_context_for_parsed(catalog, index, &output, "", document.root());
    let validated = catalog
        .resolve_schema(definition, Some(&context))
        .and_then(|schema| schema.validate_shared(document));
    match validated {
        Ok(schema_findings) => findings.extend(
            schema_findings
                .into_iter()
                .filter(|finding| projected.projection.issues.is_empty() || finding.span.is_some())
                .map(|finding| Finding {
                    severity: match finding.severity {
                        salp_json::Severity::Error => Severity::Error,
                        salp_json::Severity::Warning => Severity::Warning,
                    },
                    range: finding.span.map_or(0..0, |span| span.range()),
                    message: finding.message,
                    help: (!finding.help.is_empty()).then_some(finding.help),
                    code: Some(format!("salp.schema.{definition}")),
                    source: Some("salp".into()),
                    context: FindingContext {
                        definition: Some(definition.into()),
                        path: Some(finding.instance_path.clone()),
                        pointer: Some(finding.instance_path),
                        subcode: Some(finding.code),
                        accepts_string: finding.accepts_string,
                        ..Default::default()
                    },
                    ..Default::default()
                }),
        ),
        Err(error) => findings.push(Finding {
            severity: Severity::Warning,
            code: Some("salp.schema.unavailable".into()),
            source: Some("salp".into()),
            message: error.to_string(),
            ..Default::default()
        }),
    }
    findings
}

pub(crate) fn symbols(snapshot: &DocumentSnapshot) -> Vec<DocumentSymbol> {
    fn children(node: JsonNode<'_>, snapshot: &DocumentSnapshot) -> Vec<DocumentSymbol> {
        let Some(object) = node.as_object() else {
            return Vec::new();
        };
        object
            .written_members()
            .map(|member| {
                let start = member.key.span().start as usize;
                let end = member.value.span().end.max(member.key.span().end) as usize;
                #[allow(deprecated)]
                DocumentSymbol {
                    name: member.key.as_str().into(),
                    detail: None,
                    kind: match member.value.kind() {
                        JsonKind::Object => SymbolKind::OBJECT,
                        JsonKind::Array => SymbolKind::ARRAY,
                        JsonKind::Number => SymbolKind::NUMBER,
                        JsonKind::True | JsonKind::False => SymbolKind::BOOLEAN,
                        _ => SymbolKind::STRING,
                    },
                    tags: None,
                    deprecated: None,
                    range: byte_range_with_index(
                        &snapshot.source,
                        start..end,
                        &snapshot.line_index,
                    ),
                    selection_range: byte_range_with_index(
                        &snapshot.source,
                        member.key.span().range(),
                        &snapshot.line_index,
                    ),
                    children: Some(children(member.value, snapshot)),
                }
            })
            .collect()
    }
    snapshot
        .projected()
        .and_then(|projected| projected.projection.document.root())
        .map_or_else(Vec::new, |root| children(root, snapshot))
}
pub(crate) fn folding(snapshot: &DocumentSnapshot) -> Vec<FoldingRange> {
    snapshot.projected().map_or_else(Vec::new, |projected| {
        projected
            .projection
            .document
            .nodes()
            .filter(|node| {
                node.is_object()
                    || node.is_array()
                    || node.is_string() && node.source_text().contains('\n')
            })
            .filter_map(|node| {
                let range = byte_range_with_index(
                    &snapshot.source,
                    node.span().range(),
                    &snapshot.line_index,
                );
                (range.end.line > range.start.line).then_some(FoldingRange {
                    start_line: range.start.line,
                    start_character: None,
                    end_line: range.end.line,
                    end_character: None,
                    kind: Some(FoldingRangeKind::Region),
                    collapsed_text: None,
                })
            })
            .collect()
    })
}

pub(crate) fn semantic_tokens(snapshot: &DocumentSnapshot) -> Vec<u32> {
    let Some(projected) = snapshot.projected() else {
        return Vec::new();
    };
    let mut tokens = Vec::new();
    for node in projected.projection.document.nodes() {
        let kind = match node.kind() {
            JsonKind::Key => 2,
            JsonKind::String => 6,
            JsonKind::Number => 5,
            JsonKind::True | JsonKind::False | JsonKind::Null => 0,
            _ => continue,
        };
        let span = node.span().range();
        let mut start = span.start;
        for part in snapshot.source[span].split_inclusive('\n') {
            let text = part.trim_end_matches(['\r', '\n']);
            if !text.is_empty() {
                let position = snapshot.line_index.position(&snapshot.source, start);
                tokens.push((
                    position.line,
                    position.character,
                    text.encode_utf16().count() as u32,
                    kind,
                ));
            }
            start += part.len();
        }
    }
    tokens.sort_unstable();
    // Values a language copies, such as YAML aliases, share one range.
    tokens.dedup_by_key(|&mut (line, column, ..)| (line, column));
    let (mut line, mut column) = (0, 0);
    let mut result = Vec::new();
    for (next_line, next_column, length, kind) in tokens {
        result.extend([
            next_line - line,
            if next_line == line {
                next_column - column
            } else {
                next_column
            },
            length,
            kind,
            0,
        ]);
        line = next_line;
        column = next_column;
    }
    result
}
