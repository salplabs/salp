//! Shared diagnostics, validation helpers, and fix computation.

use lsp_types::{
    CodeAction, CodeActionKind, CodeActionOrCommand, Diagnostic, TextEdit, Uri, WorkspaceEdit,
};
use salp_bedrock::BedrockProjectIndex;
use salp_bedrock_catalog::{BedrockCatalog, BedrockValidationContext};
use salp_json::{
    JsonDiagnosticSeverity, JsonDocument, JsonParseError, JsonPathSegment, JsonSource,
    JsonSourceIndex, JsonSourceToken, JsonSourceTokenKind,
};
use salp_mcfunction::{McfunctionLanguageService, ParsedEmbeddedMcfunction, SchemaValueProvider};
use salp_molang::{MolangLanguageService, MolangSource, ParsedEmbeddedMolang};
use salp_syntax::Trivia;
use serde_json::Value;
use std::collections::{BTreeMap, HashMap};

use std::sync::Arc;

use crate::documents::{scan_embedded_json, scan_embedded_molang, uri_path_string};
use crate::documents::{DocumentSnapshot, Language};
use crate::mcfunction::{LspSchemaValueProvider, McfunctionSchemaTable};
use crate::transformer::{transformer_findings, TransformerInfo};
use crate::{Finding, FindingContext, FindingEdit, FindingFix, Severity};
use salp_text::LineIndex;

/// Structured fixes for diagnostic data; "Add" fixes get the property's
/// starter value.
fn schema_fixes_native(
    catalog: &BedrockCatalog,
    definition: &str,
    fixes: &[salp_bedrock_catalog::BedrockSchemaFix],
) -> Vec<salp_bedrock_catalog::BedrockSchemaFix> {
    fixes
        .iter()
        .map(|fix| {
            let mut fix = fix.clone();
            if fix.value == Some(Value::Null) {
                if let Some((object, name)) = fix.pointer.rsplit_once('/') {
                    let name = salp_json::decode_pointer_segment(name);
                    fix.value = Some(crate::handlers::quick_fixes::required_property_value(
                        catalog, definition, object, &name,
                    ));
                }
            }
            fix
        })
        .collect()
}

/// Tag each diagnostic with the JSON Pointer of the value it is about
/// (`data.pointer`), so visual editors place it on the right field. Schema
/// findings already know their instance path; embedded Molang and command
/// findings sit inside a string value. Transformer findings belong to the
/// top-level comment and get no pointer.
pub(crate) fn attach_json_pointers(findings: &mut [Finding], document: &JsonDocument) {
    for finding in findings {
        if finding.context.pointer.is_some() || finding.context.transformer.is_some() {
            continue;
        }
        finding.context.pointer = finding.context.path.clone().or_else(|| {
            // The document's structure, which also places schema findings.
            document.value_path_at(finding.range.start).map(|path| {
                path.iter()
                    .map(|segment| match segment {
                        JsonPathSegment::Property(key) => {
                            format!("/{}", key.replace('~', "~0").replace('/', "~1"))
                        }
                        JsonPathSegment::ArrayIndex(index) => format!("/{index}"),
                    })
                    .collect::<String>()
            })
        });
    }
}

/// Language services and project state a diagnostics pass reads. Background
/// workers build this from owned copies so no database handle is held while
/// project-dependent validation runs.
pub(crate) struct DiagnosticsContext<'a> {
    pub(crate) bedrock: Option<&'a BedrockCatalog>,
    pub(crate) project_index: Option<&'a Arc<BedrockProjectIndex>>,
    pub(crate) validation: Option<BedrockValidationContext>,
    pub(crate) molang: &'a MolangLanguageService,
    pub(crate) mcfunction: &'a McfunctionLanguageService,
    /// Optional per-snapshot lock-free table of pre-indexed mcfunction schema
    /// values shared across batch worker threads.
    pub(crate) mcfunction_schema: Option<&'a McfunctionSchemaTable>,
    pub(crate) transformers: &'a [TransformerInfo],
    pub(crate) rules: &'a salp_project_config::RuleSet,
    /// The ids of the installed extensions, if known.
    pub(crate) installed: Option<&'a [String]>,
    /// Open editor documents retain a per-snapshot validation cache slot so
    /// unrelated edits reuse findings without any catalog-wide lock; closed
    /// project sweeps skip cache bookkeeping completely.
    pub(crate) reuse_validation_result: bool,
    /// Report what `salp-ignore` comments silence, and nothing about them.
    pub(crate) keep_ignored: bool,
    /// The document's latest build output, when transforms such as
    /// `@import` changed it: entity lints count what it adds.
    pub(crate) built: Option<Arc<JsonDocument>>,
}

/// The one diagnostics computation for a document version. Foreground
/// publishes, background workers and the WASM inline poll all call this with
/// a completed snapshot. `configuration` holds what the script checker found
/// in a JSON file that configures it, or `None` if it could not check the file.
pub(crate) fn document_findings(
    cx: &DiagnosticsContext<'_>,
    uri: &str,
    language: Language,
    snapshot: &DocumentSnapshot,
    configuration: Option<Vec<Finding>>,
) -> Vec<Finding> {
    let text = snapshot.source.as_ref();
    // Findings and their fixes share one pointer index of a JSON document.
    let pointers = snapshot
        .json_index()
        .zip(snapshot.json_document_of(text))
        .map(|(index, document)| SourcePointers::new(text, index, document));
    let mut diagnostics = match language {
        Language::Molang => snapshot
            .molang()
            .map(AsRef::as_ref)
            .map_or_else(Vec::new, |parsed| {
                cx.molang
                    .findings_parsed(parsed)
                    .into_iter()
                    .map(Finding::from)
                    .collect()
            }),
        Language::Mcfunction => {
            let mut diagnostics =
                snapshot
                    .mcfunction_index()
                    .map(AsRef::as_ref)
                    .map_or_else(Vec::new, |index| {
                        let provider = LspSchemaValueProvider::from_project_index(
                            cx.bedrock,
                            cx.project_index.map(Arc::as_ref),
                        )
                        .with_schema_table(cx.mcfunction_schema)
                        .with_document_index(index);
                        cx.mcfunction
                            .findings_with_index(index, &provider)
                            .into_iter()
                            .map(Finding::from)
                            .collect()
                    });
            if let Some(catalog) = cx.bedrock {
                append_embedded_json_findings(
                    &mut diagnostics,
                    catalog,
                    text,
                    std::slice::from_ref(snapshot.standalone_command()),
                    cx.mcfunction,
                );
            }
            diagnostics
        }
        Language::Lang => snapshot
            .lang()
            .map(AsRef::as_ref)
            .map_or_else(Vec::new, |parsed| {
                let mut diagnostics = crate::lang::findings_parsed(parsed);
                if let Some(header) = crate::lang::transformer_source(text) {
                    diagnostics.extend(crate::transformer::transformer_findings_in(
                        &header,
                        cx.transformers,
                        crate::lang::transformer_region(&header),
                    ));
                }
                if let Some(index) = cx.project_index {
                    diagnostics.extend(crate::lang::project_findings(
                        &uri_path_string(uri),
                        text,
                        Some(parsed),
                        index,
                    ));
                }
                diagnostics
            }),
        Language::Extension => crate::features::projected::findings(
            uri,
            snapshot,
            cx.bedrock,
            cx.project_index.map(Arc::as_ref),
            cx.transformers,
        ),
        Language::Json => 'json: {
            // A completed snapshot holds its strict document or its error.
            let parsed = match (snapshot.json_document(), snapshot.json_error()) {
                (Some(document), _) => Ok(document),
                (None, Some(error)) => Err(error),
                (None, None) => break 'json Vec::new(),
            };
            let (Some(pointers), Some(document)) =
                (pointers.as_ref(), snapshot.json_document_of(text))
            else {
                break 'json Vec::new();
            };
            let project_index = cx.project_index.map(Arc::as_ref);
            let provider = LspSchemaValueProvider::from_project_index(cx.bedrock, project_index)
                .with_schema_table(cx.mcfunction_schema);
            let path = uri_path_string(uri);
            let mut diagnostics = json_findings(
                &path,
                text,
                cx.bedrock,
                snapshot.schema_context(),
                project_index,
                cx.built.as_deref(),
                cx.validation.as_ref(),
                cx.molang,
                cx.mcfunction,
                &provider,
                parsed,
                pointers,
                snapshot.scanned_embedded_molang(),
                snapshot.embedded_mcfunction(),
                cx.transformers,
                cx.reuse_validation_result
                    .then(|| snapshot.validation_cache())
                    .flatten(),
            );
            if let Some(index) = project_index {
                diagnostics.extend(crate::lang::project_findings(&path, text, None, index));
            }
            attach_json_pointers(&mut diagnostics, document);
            diagnostics
        }
        Language::Script | Language::Other => Vec::new(),
    };
    normalize_findings(&mut diagnostics);
    let configuration_checked = configuration.is_some();
    diagnostics.extend(configuration.unwrap_or_default());
    let no_comments = Trivia::default();
    let trivia = if cx.keep_ignored {
        Some(&no_comments)
    } else {
        snapshot.trivia(language, text)
    };
    // An unfinished JSON document is not validated yet.
    let complete = || {
        configuration_checked
            && cx.bedrock.is_some()
            && cx.project_index.is_some()
            && !(language == Language::Json && json_is_incomplete(text))
    };
    crate::rules::finish_findings(
        &mut diagnostics,
        (cx.rules, cx.installed),
        uri,
        text,
        trivia,
        complete,
    );
    if let Some(pointers) = &pointers {
        attach_fixes(&mut diagnostics, text, pointers);
    }
    diagnostics
}

#[allow(clippy::too_many_arguments)]
fn json_findings(
    path: &str,
    source: &str,
    catalog: Option<&BedrockCatalog>,
    definition: Option<&str>,
    project_index: Option<&BedrockProjectIndex>,
    built: Option<&JsonDocument>,
    validation_context: Option<&BedrockValidationContext>,
    molang: &MolangLanguageService,
    mcfunction: &McfunctionLanguageService,
    mcfunction_provider: &dyn SchemaValueProvider,
    // The snapshot's strict document, or its first syntax error.
    parsed: Result<&Arc<JsonDocument>, &JsonParseError>,
    pointers: &SourcePointers<'_>,
    embedded_snapshot: Option<&[ParsedEmbeddedMolang]>,
    embedded_mcfunction_snapshot: &[ParsedEmbeddedMcfunction],
    transformers: &[TransformerInfo],
    validation_cache: Option<
        &std::sync::Mutex<Option<salp_bedrock_catalog::CachedValidationResult>>,
    >,
) -> Vec<Finding> {
    let mut transformer_diags = transformer_findings(source, transformers);
    if let (Some(catalog), Some(_), Some(context)) = (catalog, project_index, validation_context) {
        transformer_diags.extend(crate::transformer::check_directive_paths(
            source,
            transformers,
            catalog,
            context,
        ));
    }
    match parsed {
        Ok(document) => {
            let Some(root) = document.root() else {
                return transformer_diags;
            };
            let Some((catalog, definition)) = catalog.zip(definition) else {
                return transformer_diags;
            };
            // A syntactically recoverable trailing comma/colon is common
            // while typing. Schema validation at that point tends to report
            // an unrelated `anyOf` failure, so wait for the next edit.
            let Some(validation) = (!json_is_incomplete(source)).then(|| {
                let fallback;
                let context = match validation_context {
                    Some(context) => context,
                    None => {
                        fallback = crate::queries::validation_context_for_parsed(
                            catalog,
                            project_index,
                            path,
                            source,
                            Some(root),
                        );
                        &fallback
                    }
                };
                catalog
                    .resolve_schema(definition, Some(context))
                    .and_then(|schema| match validation_cache {
                        Some(slot) => schema.validate_cached(document, slot),
                        None => schema.validate(root),
                    })
            }) else {
                return transformer_diags;
            };
            let mut diagnostics = transformer_diags;
            diagnostics.extend(match validation {
                Ok(findings) => findings
                    .into_iter()
                    .map(|finding| {
                        let subcode = finding.code.clone();
                        Finding {
                            range: schema_finding_range(pointers, &finding),
                            severity: schema_severity(finding.severity),
                            code: Some(format!("salp.schema.{definition}")),
                            source: Some("salp".into()),
                            help: Some(finding.help),
                            context: FindingContext {
                                path: Some(finding.instance_path),
                                definition: Some(definition.into()),
                                subcode: Some(subcode),
                                undeclared: finding.declare,
                                schema_fixes: schema_fixes_native(
                                    catalog,
                                    definition,
                                    &finding.fixes,
                                ),
                                ..Default::default()
                            },
                            message: finding.message,
                            ..Default::default()
                        }
                    })
                    .collect::<Vec<_>>(),
                Err(error) => vec![Finding {
                    range: 0..0,
                    severity: Severity::Warning,
                    code: Some("salp.schema.unavailable".into()),
                    source: Some("salp".into()),
                    message: error.to_string(),
                    ..Default::default()
                }],
            });

            append_embedded_molang_findings(
                &mut diagnostics,
                catalog,
                molang,
                definition,
                source,
                document,
                embedded_snapshot,
            );
            if crate::geometry_lints::checks(definition) {
                if let Some(value) = document.root_value() {
                    diagnostics.extend(crate::geometry_lints::geometry_findings(&value, pointers));
                    if let Some(index) = project_index {
                        diagnostics.extend(crate::geometry_lints::owner_findings(
                            &value, pointers, index,
                        ));
                    }
                }
            }
            if crate::entity_lints::checks(definition) {
                if let (Some(root), Some(index)) = (document.root(), project_index) {
                    diagnostics.extend(crate::entity_lints::entity_findings(
                        path,
                        root,
                        built.and_then(JsonDocument::root),
                        pointers,
                        index,
                    ));
                }
            }
            if crate::controller_lints::checks(definition) {
                if let Some(value) = document.root_value() {
                    diagnostics.extend(crate::controller_lints::controller_findings(
                        definition, &value, pointers,
                    ));
                    if let Some(index) = project_index {
                        diagnostics.extend(crate::controller_lints::owner_findings(
                            definition, &value, pointers, index,
                        ));
                    }
                }
            }
            if crate::material_lints::checks(definition) {
                if let Some(value) = document.root_value() {
                    diagnostics.extend(crate::material_lints::material_findings(
                        path,
                        &value,
                        pointers,
                        catalog,
                        project_index,
                    ));
                }
            }
            diagnostics.extend(
                mcfunction
                    .embedded_findings(embedded_mcfunction_snapshot, mcfunction_provider)
                    .into_iter()
                    .map(Finding::from),
            );
            append_embedded_json_findings(
                &mut diagnostics,
                catalog,
                source,
                embedded_mcfunction_snapshot,
                mcfunction,
            );
            normalize_findings(&mut diagnostics);
            diagnostics
        }
        Err(error) => {
            let diagnostic = error.diagnostic();
            let diagnostic_code = diagnostic.code.clone();
            let mut diagnostics = vec![Finding {
                range: diagnostic.range,
                severity: match diagnostic.severity {
                    JsonDiagnosticSeverity::Error => Severity::Error,
                    JsonDiagnosticSeverity::Warning => Severity::Warning,
                },
                code: Some("salp.json.syntax".into()),
                source: Some("salp.json".into()),
                message: diagnostic.message,
                help: diagnostic.help,
                context: FindingContext {
                    syntax_code: Some(diagnostic_code),
                    ..Default::default()
                },
                ..Default::default()
            }];
            diagnostics.extend(transformer_diags);
            diagnostics
        }
    }
}

/// What a script's findings read besides its text.
pub(crate) struct ScriptContext<'a> {
    pub(crate) mcfunction: &'a McfunctionLanguageService,
    pub(crate) catalog: Option<&'a BedrockCatalog>,
    pub(crate) project_index: Option<Arc<BedrockProjectIndex>>,
    pub(crate) rules: &'a salp_project_config::RuleSet,
    /// The ids of the installed extensions, if known.
    pub(crate) installed: Option<&'a [String]>,
    /// Report what `salp-ignore` comments silence, and nothing about them.
    pub(crate) keep_ignored: bool,
}

/// Every finding of a script: what the checker found (`None` if it did not run),
/// and the findings of the commands it runs.
pub(crate) fn script_findings(
    cx: ScriptContext<'_>,
    uri: &str,
    source: &str,
    checked: Option<Vec<Finding>>,
    commands: &[ParsedEmbeddedMcfunction],
) -> Vec<Finding> {
    let complete = checked.is_some()
        && (commands.is_empty() || cx.catalog.is_some() && cx.project_index.is_some());
    let mut findings = checked.unwrap_or_default();
    findings.extend(script_command_findings(
        source,
        commands,
        cx.mcfunction,
        cx.catalog,
        cx.project_index,
    ));
    crate::rules::finish_findings(
        &mut findings,
        (cx.rules, cx.installed),
        uri,
        source,
        cx.keep_ignored.then_some(&Trivia::default()),
        || complete,
    );
    findings
}

/// Findings of the commands a script runs, as positions in the script:
/// syntax, unknown functions, slash policy and their embedded JSON.
fn script_command_findings(
    source: &str,
    commands: &[ParsedEmbeddedMcfunction],
    mcfunction: &McfunctionLanguageService,
    catalog: Option<&BedrockCatalog>,
    project_index: Option<Arc<BedrockProjectIndex>>,
) -> Vec<Finding> {
    if commands.is_empty() {
        return Vec::new();
    }
    let provider = LspSchemaValueProvider::new(catalog, project_index);
    let mut findings: Vec<Finding> = mcfunction
        .embedded_findings(commands, &provider)
        .into_iter()
        .map(Finding::from)
        .collect();
    if let Some(catalog) = catalog {
        append_embedded_json_findings(&mut findings, catalog, source, commands, mcfunction);
    }
    findings
}

pub(crate) fn append_embedded_json_findings(
    diagnostics: &mut Vec<Finding>,
    catalog: &BedrockCatalog,
    _outer_source: &str,
    embedded_mcfunction: &[ParsedEmbeddedMcfunction],
    mcfunction: &McfunctionLanguageService,
) {
    for embedded in scan_embedded_json(embedded_mcfunction, mcfunction) {
        let document = &embedded.document;
        let root = match JsonParseError::from_document(document, Some("<embedded-json>")) {
            None => document.root(),
            Some(error) => {
                let diagnostic = error.diagnostic();
                diagnostics.push(Finding {
                    range: embedded.map_byte_range(diagnostic.range),
                    severity: match diagnostic.severity {
                        JsonDiagnosticSeverity::Error => Severity::Error,
                        JsonDiagnosticSeverity::Warning => Severity::Warning,
                    },
                    code: Some("salp.json.embedded.syntax".into()),
                    source: Some("salp.json".into()),
                    message: diagnostic.message.clone(),
                    ..Default::default()
                });
                continue;
            }
        };
        let findings = match catalog
            .resolve_schema(&embedded.schema_reference, None)
            .and_then(|schema| root.map_or(Ok(Vec::new()), |root| schema.validate(root)))
        {
            Ok(findings) => findings,
            Err(error) => {
                diagnostics.push(Finding {
                    range: embedded.map_byte_range(0..0),
                    severity: Severity::Warning,
                    code: Some("salp.schema.unavailable".into()),
                    source: Some("salp".into()),
                    message: error.to_string(),
                    ..Default::default()
                });
                continue;
            }
        };
        let pointers = SourcePointers::new(&embedded.source, &embedded.json_index, document);
        diagnostics.extend(findings.into_iter().map(|finding| {
            let range = schema_finding_range(&pointers, &finding);
            Finding {
                range: embedded.map_byte_range(range),
                severity: schema_severity(finding.severity),
                code: Some("salp.schema.embedded.json".into()),
                source: Some("salp".into()),
                help: Some(finding.help),
                context: FindingContext {
                    path: Some(finding.instance_path),
                    definition: Some(embedded.schema_reference.clone()),
                    subcode: Some(finding.code),
                    ..Default::default()
                },
                message: finding.message,
                ..Default::default()
            }
        }));
    }
}

pub(crate) fn append_embedded_molang_findings(
    diagnostics: &mut Vec<Finding>,
    catalog: &BedrockCatalog,
    molang: &MolangLanguageService,
    definition: &str,
    source: &str,
    document: &JsonDocument,
    embedded_snapshot: Option<&[ParsedEmbeddedMolang]>,
) {
    // A scanned snapshot is final; scan here only when it was not computed.
    if let Some(entries) = embedded_snapshot {
        if entries.is_empty() {
            return;
        }
        diagnostics.extend(
            molang
                .document_findings(MolangSource::JsoncParsed { source, entries })
                .into_iter()
                .map(Finding::from),
        );
    } else if let Ok(languages) = catalog.embedded_languages(definition) {
        let parse = |decoded: &str| std::sync::Arc::new(salp_molang::parse(decoded));
        let entries = scan_embedded_molang(document, &languages, &parse);
        diagnostics.extend(
            molang
                .document_findings(MolangSource::JsoncParsed {
                    source,
                    entries: &entries,
                })
                .into_iter()
                .map(Finding::from),
        );
    }
}

pub(crate) fn normalize_findings(findings: &mut Vec<Finding>) {
    findings.sort_by_key(|finding| (finding.range.start, finding.range.end, finding.code.clone()));
    findings.dedup_by(|left, right| {
        left.range == right.range && left.code == right.code && left.message == right.message
    });
}

pub(crate) fn json_is_incomplete(source: &str) -> bool {
    let bytes = source.as_bytes();
    // Without a possible comment, only the last non-whitespace byte matters.
    if memchr::memchr(b'/', bytes).is_none() {
        return matches!(
            bytes.trim_ascii_end().last(),
            Some(b':' | b',' | b'{' | b'[')
        );
    }
    let mut end = bytes.trim_ascii_end().len();
    let trivia = salp_syntax::Trivia::slash_comments(source, b'"');
    for comment in trivia.comments().iter().rev() {
        if (comment.span.end as usize) < end {
            break;
        }
        end = bytes[..comment.span.start as usize].trim_ascii_end().len();
    }
    matches!(bytes[..end].last(), Some(b':' | b',' | b'{' | b'['))
}

/// Maps the pointers of many findings in one document to source ranges by
/// walking a parsed document's nodes: the snapshot's strict document, or one
/// parsed (with recovery) on first use when there is none.
pub(crate) struct SourcePointers<'a> {
    source: &'a str,
    index: &'a JsonSourceIndex,
    document: &'a JsonDocument,
}

impl<'a> SourcePointers<'a> {
    pub(crate) fn new(
        source: &'a str,
        index: &'a JsonSourceIndex,
        document: &'a JsonDocument,
    ) -> Self {
        Self {
            source,
            index,
            document,
        }
    }

    /// The token stream, read only where a fix needs it.
    pub(crate) fn tokens(&self) -> &[JsonSourceToken] {
        self.index.tokens()
    }

    /// A pointer's containing property or item, as `json_pointer_range` gives it.
    pub(crate) fn get(&self, pointer: &str) -> Option<std::ops::Range<usize>> {
        self.document.pointer_range(pointer)
    }

    /// [`Self::get`], or the document's first byte for an unknown pointer.
    pub(crate) fn range(&self, pointer: &str) -> std::ops::Range<usize> {
        self.get(pointer).unwrap_or(0..self.source.len().min(1))
    }
}

fn schema_severity(severity: salp_json::Severity) -> Severity {
    match severity {
        salp_json::Severity::Error => Severity::Error,
        salp_json::Severity::Warning => Severity::Warning,
    }
}

/// Where a schema finding is shown: an unknown property at its key, which
/// the validator spans exactly, and anything else at its property or item.
pub(crate) fn schema_finding_range(
    pointers: &SourcePointers<'_>,
    finding: &salp_bedrock_catalog::BedrockSchemaDiagnostic,
) -> std::ops::Range<usize> {
    if let Some(span) = finding.pointer_span {
        return span.start as usize..span.end as usize;
    }
    match finding.span {
        Some(span) if finding.code == "unknown-property" => span.start as usize..span.end as usize,
        _ => pointers.range(&finding.instance_path),
    }
}

fn quick_fix_action(
    title: &str,
    diagnostics: Option<Vec<Diagnostic>>,
    edit: Option<WorkspaceEdit>,
) -> CodeActionOrCommand {
    CodeActionOrCommand::CodeAction(CodeAction {
        title: title.to_owned(),
        kind: Some(CodeActionKind::QUICKFIX),
        diagnostics,
        is_preferred: Some(true),
        disabled: None,
        edit,
        command: None,
        data: None,
    })
}

/// Compute fixes while findings still carry typed schema context and byte spans.
fn attach_fixes(findings: &mut [Finding], source: &str, pointers: &SourcePointers<'_>) {
    let mut closers = None;
    let mut renamed = BTreeMap::new();
    for finding in findings {
        // Allowed values come from completion (`allowed_value_fixes`).
        if !matches!(
            finding.context.subcode.as_deref(),
            Some("enum" | "newer-version" | "reference" | "undeclared")
        ) && !finding.context.schema_fixes.is_empty()
        {
            // Visual editors get the schema fixes, so they lose impossible ones too.
            let Finding { context, fixes, .. } = finding;
            fixes.clear();
            context.schema_fixes.retain(|fix| {
                let edit =
                    crate::schema_fixes::schema_fix_edit(source, pointers.tokens(), pointers, fix);
                let Some((range, new_text)) = edit else {
                    return false;
                };
                // Fixing two misspellings of one name together would double it.
                if let Some(pointer) = crate::schema_fixes::renamed_pointer(fix) {
                    let first = renamed
                        .entry(pointer)
                        .or_insert_with(|| fix.pointer.clone());
                    if *first != fix.pointer {
                        return false;
                    }
                }
                fixes.push(FindingFix {
                    title: fix.title.clone(),
                    edits: vec![FindingEdit { range, new_text }],
                });
                true
            });
            continue;
        }
        let subcode = finding
            .context
            .syntax_code
            .as_deref()
            .or(finding.code.as_deref())
            .unwrap_or_default();
        let (title, new_text, insert) = match subcode {
            "salp.json.syntax.missing_colon" => ("Insert missing colon", ": ".into(), true),
            "salp.json.syntax.missing_comma" => ("Insert missing comma", ", ".into(), true),
            "salp.json.syntax.unexpected" => ("Remove unexpected token", String::new(), false),
            "salp.json.syntax.property_name" => {
                let raw = source.get(finding.range.clone()).unwrap_or_default().trim();
                (
                    "Quote property name",
                    serde_json::to_string(raw).unwrap_or_else(|_| format!("\"{raw}\"")),
                    false,
                )
            }
            "salp.json.syntax.value" | "salp.json.syntax.array_item" => {
                let closer = if subcode == "salp.json.syntax.value" {
                    "}"
                } else {
                    "]"
                };
                let missing = match source.get(finding.range.clone()) {
                    Some(",") => {
                        let next = crate::completion::skip_json_trivia(source, finding.range.end);
                        !source[next..].starts_with(closer)
                    }
                    Some(token) if token == closer => true,
                    Some("}" | "]") => {
                        // Recovery can use a mismatched closer to close the
                        // parent. Only replace a delimiter the parser skipped.
                        if pointers.document.nodes().any(|node| {
                            node.span().end as usize == finding.range.end
                                && !node.is_incomplete()
                                && (node.is_array() || node.is_object())
                        }) {
                            continue;
                        }
                        false
                    }
                    _ => false,
                };
                ("Insert default value", "null".into(), missing)
            }
            "salp.json.syntax.incomplete" => {
                let text = closers.get_or_insert_with(|| {
                    JsonSource::container_stack_at_offset_with_tokens(
                        source,
                        pointers.tokens(),
                        source.len(),
                    )
                    .iter()
                    .rev()
                    .map(|open| match open {
                        b'{' => '}',
                        b'[' => ']',
                        _ => '?',
                    })
                    .collect::<String>()
                });
                ("Close JSON document", text.clone(), true)
            }
            "salp.json.syntax.trailing_comma" => {
                for pair in pointers.tokens().windows(2) {
                    if pair[0].kind == JsonSourceTokenKind::Comma
                        && matches!(
                            pair[1].kind,
                            JsonSourceTokenKind::CloseObject | JsonSourceTokenKind::CloseArray
                        )
                        && finding.range.start <= pair[0].range.start
                        && pair[0].range.end <= finding.range.end
                    {
                        finding.fixes.push(FindingFix {
                            title: "Remove trailing comma".into(),
                            edits: vec![FindingEdit {
                                range: pair[0].range.clone(),
                                new_text: String::new(),
                            }],
                        });
                    }
                }
                continue;
            }
            _ => continue,
        };
        let range = if insert {
            finding.range.start..finding.range.start
        } else {
            finding.range.clone()
        };
        finding.fixes.push(FindingFix {
            title: title.into(),
            edits: vec![FindingEdit { range, new_text }],
        });
    }
}

/// Serialize already-computed native fixes for the diagnostics requested by an LSP client.
pub(crate) fn json_code_actions(
    uri: &str,
    source: &str,
    findings: &[Finding],
    diagnostics: &[Diagnostic],
) -> Vec<CodeActionOrCommand> {
    let lines = LineIndex::new(source);
    let mut actions = Vec::new();
    for finding in findings {
        let diagnostic = finding.to_lsp(source, &lines);
        if !diagnostics
            .iter()
            .any(|requested| diagnostic_matches(finding, &diagnostic, requested))
        {
            continue;
        }
        for (index, fix) in finding.fixes.iter().enumerate() {
            let Some(uri) = uri.parse::<Uri>().ok() else {
                continue;
            };
            #[allow(clippy::mutable_key_type)]
            let mut changes = HashMap::new();
            changes.insert(
                uri,
                fix.edits
                    .iter()
                    .map(|edit| {
                        TextEdit::new(
                            lines.byte_range_to_lsp(source, edit.range.clone()),
                            edit.new_text.clone(),
                        )
                    })
                    .collect(),
            );
            let mut action = quick_fix_action(
                &fix.title,
                Some(vec![diagnostic.clone()]),
                Some(WorkspaceEdit {
                    changes: Some(changes),
                    ..Default::default()
                }),
            );
            if let CodeActionOrCommand::CodeAction(action) = &mut action {
                action.is_preferred = Some(index == 0);
            }
            actions.push(action);
        }
    }
    if diagnostics.is_empty() {
        actions.push(CodeActionOrCommand::CodeAction(CodeAction {
            title: "Format JSONC document".into(),
            kind: Some(CodeActionKind::new("source.formatDocument")),
            ..Default::default()
        }));
    }
    actions
}

pub(crate) fn diagnostic_matches(
    finding: &Finding,
    diagnostic: &Diagnostic,
    requested: &Diagnostic,
) -> bool {
    let code_matches = requested.code == diagnostic.code
        || matches!(&requested.code, Some(lsp_types::NumberOrString::String(code))
            if Some(code.as_str()) == finding.context.syntax_code.as_deref());
    requested.range == diagnostic.range && requested.message == diagnostic.message && code_matches
}
