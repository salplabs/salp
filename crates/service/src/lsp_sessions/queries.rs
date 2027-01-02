//! Wire project-query routing belongs to the service, within the language session actor.

use salp_analysis::Analysis;
use salp_protocol::{
    FeatureGroup, HostError, LanguageQuery, LanguageQueryResult, TextPosition, TextRange,
    TransformerComment, TransformerDescriptor, TransformerOptionDescriptor,
    TransformerStatementInfo, TranslationEntry, TranslationFile,
};

impl super::session::LspSessionState {
    #[cfg(test)]
    pub(crate) fn query(&mut self, query: LanguageQuery) -> Result<LanguageQueryResult, HostError> {
        self.query_layered(query, None)
    }

    pub(crate) fn query_layered(
        &mut self,
        query: LanguageQuery,
        vanilla: Option<&salp_bedrock::VanillaLayer>,
    ) -> Result<LanguageQueryResult, HostError> {
        let analysis = match query.inputs() {
            salp_protocol::QueryInputs::Document => {
                self.ensure_open()?;
                self.server.analysis()
            }
            _ => self.current_project()?,
        };
        answer_layered(analysis, query, vanilla)
    }

    fn current_project(&mut self) -> Result<&Analysis, HostError> {
        self.ensure_open()?;
        self.server.commit_project_query_inputs();
        Ok(self.server.analysis())
    }

    /// The project's packs as a layer for reading block textures off the
    /// session: committed buffers included, shared by `Arc`, never copied.
    #[cfg(feature = "vanilla")]
    pub(crate) fn texture_layer(&mut self) -> Result<Option<salp_bedrock::PackLayer>, HostError> {
        Ok(self.current_project()?.pack_layer())
    }

    /// The jigsaw view, template entries and bytes the index holds, with
    /// pending buffer edits committed first.
    pub(crate) fn jigsaw_preview_sources(
        &mut self,
        source_path: &str,
    ) -> Result<salp_bedrock::index_queries::JigsawPreviewSources, HostError> {
        self.current_project()?
            .jigsaw_preview_sources(source_path)
            .ok_or_else(|| crate::error::internal("the project is not indexed yet"))?
            .map_err(crate::error::internal)
    }
}

#[cfg(test)]
fn answer(analysis: &Analysis, query: LanguageQuery) -> Result<LanguageQueryResult, HostError> {
    answer_layered(analysis, query, None)
}

fn answer_layered(
    analysis: &Analysis,
    query: LanguageQuery,
    vanilla: Option<&salp_bedrock::VanillaLayer>,
) -> Result<LanguageQueryResult, HostError> {
    validate_layered(&query)?;
    if answers_layered(&query, vanilla.is_some()) {
        let project = analysis.pack_layer();
        return Ok(answer_over_layers(
            &salp_bedrock::Layers::new(project.as_ref(), vanilla),
            query,
        ));
    }
    Ok(match query {
        LanguageQuery::ProjectRevision => LanguageQueryResult::ProjectRevision {
            revision: analysis.project_revision(),
        },
        // A release that is not installed adds nothing to the session's own
        // `textDocument/definition` answer.
        LanguageQuery::Definitions { path, position, .. } => LanguageQueryResult::Definitions {
            locations: vanilla
                .map(|vanilla| definitions(analysis, &path, position, vanilla))
                .unwrap_or_default(),
        },
        LanguageQuery::SymbolReferences {
            path,
            position,
            allow_text_fallback,
            offset,
            limit,
            expected_revision,
        } => {
            validate_project_path(&path, "symbol references need a project-relative file path")?;
            let revision = analysis.project_revision();
            if expected_revision.is_some_and(|expected| expected != revision) {
                return Err(invalid_query(
                    "reference continuation is stale; restart at offset 0",
                ));
            }
            let uri = analysis
                .project_file_uri(&path)
                .ok_or_else(|| invalid_query("project analysis is unavailable"))?;
            let start = offset as usize;
            let report = analysis.provenance_references(
                &uri,
                (position.line, position.character),
                allow_text_fallback,
                start..start.saturating_add(limit.clamp(1, 500) as usize),
            );
            let total = report.total as u32;
            let offset = offset.min(total);
            let mut size = 0;
            let mut encoded = Vec::new();
            let mut page_hits = Vec::new();
            for (path, range, semantic) in report.locations {
                let hit = salp_protocol::SymbolReferenceHit {
                    path,
                    range: TextRange {
                        start: TextPosition {
                            line: range.start.line,
                            character: range.start.character,
                        },
                        end: TextPosition {
                            line: range.end.line,
                            character: range.end.character,
                        },
                    },
                    provenance: if semantic {
                        salp_protocol::ReferenceProvenance::Semantic
                    } else {
                        salp_protocol::ReferenceProvenance::TextFallback
                    },
                };
                encoded.clear();
                serde_json::to_writer(&mut encoded, &hit)
                    .map_err(|_| invalid_query("invalid reference location"))?;
                if size + encoded.len() > 55_000 {
                    break;
                }
                size += encoded.len();
                page_hits.push(hit);
            }
            if offset < total && page_hits.is_empty() {
                return Err(invalid_query(
                    "reference location exceeds the result budget",
                ));
            }
            let end = offset + page_hits.len() as u32;
            let kind = match report.kind {
                salp_analysis::ReferenceKind::Typed => salp_protocol::ReferenceSymbolKind::Typed,
                salp_analysis::ReferenceKind::Function => {
                    salp_protocol::ReferenceSymbolKind::Function
                }
                salp_analysis::ReferenceKind::Translation => {
                    salp_protocol::ReferenceSymbolKind::Translation
                }
                salp_analysis::ReferenceKind::Text => salp_protocol::ReferenceSymbolKind::Text,
                salp_analysis::ReferenceKind::Unavailable => {
                    salp_protocol::ReferenceSymbolKind::Unavailable
                }
            };
            LanguageQueryResult::SymbolReferences { page: salp_protocol::SymbolReferencePage {
                symbol: report.symbol, kind, revision, offset, total, complete: end == total,
                next_offset: (end < total).then_some(end), hits: page_hits,
                coverage: "Partial project index: catalog-typed JSON, parsed mcfunction and scoped translation references. Text fallback is a heuristic when explicitly enabled; unsupported languages and unresolved relationships are not a complete reference graph.".into(),
            } }
        }
        LanguageQuery::RenamePlan {
            path,
            position,
            new_name,
        } => {
            let uri = semantic_query_uri(analysis, &path)?;
            let plan = analysis
                .semantic_rename_plan(&uri, (position.line, position.character), &new_name)
                .map_err(|error| invalid_query(&error))?;
            LanguageQueryResult::RenamePlan {
                plan: semantic_plan(plan),
            }
        }
        LanguageQuery::CodeActionPlans { path, range } => {
            let uri = semantic_query_uri(analysis, &path)?;
            let actions = analysis
                .semantic_code_action_plans(
                    &uri,
                    (
                        (range.start.line, range.start.character),
                        (range.end.line, range.end.character),
                    ),
                )
                .map_err(|error| invalid_query(&error))?;
            LanguageQueryResult::CodeActionPlans {
                actions: actions
                    .into_iter()
                    .map(|action| salp_protocol::SemanticCodeAction {
                        id: action.id,
                        title: action.title,
                        preferred: action.preferred,
                        plan: action.plan.map(semantic_plan),
                        unavailable: action.unavailable,
                    })
                    .collect(),
            }
        }
        LanguageQuery::TypeScriptSource { path } => LanguageQueryResult::TypeScriptSource {
            source: analysis.typescript_source(&path),
        },
        LanguageQuery::JsonEditorModels {
            uri,
            pointers,
            recursive,
            skip_validation,
            known,
        } => {
            let answer = analysis.json_editor_models(
                &uri,
                &pointers,
                recursive,
                skip_validation.unwrap_or(false),
                known,
            );
            LanguageQueryResult::JsonEditorModels {
                models: answer.models,
                shapes: answer.shapes,
            }
        }
        LanguageQuery::SchemaReferencePlaces {
            uri,
            pointer,
            kind,
            key,
        } => LanguageQueryResult::SchemaReferencePlaces {
            places: analysis.schema_reference_places(&uri, &pointer, &kind, &key),
        },
        LanguageQuery::JsonTransformers { uri } => LanguageQueryResult::JsonTransformers {
            comment: analysis
                .json_transformer_comment(&uri)
                .map(transformer_comment),
            catalog: analysis
                .transformer_catalog()
                .iter()
                .map(|info| TransformerDescriptor {
                    name: info.name.clone(),
                    detail: info.detail.clone(),
                    options: info
                        .options
                        .iter()
                        .map(|(name, option)| TransformerOptionDescriptor {
                            name: name.clone(),
                            description: option.description.clone(),
                            values: option.values.clone(),
                        })
                        .collect(),
                    argument_kind: info.arguments.kind.as_str().into(),
                    argument_label: info.arguments.label.clone(),
                    argument_description: info.arguments.description.clone(),
                    argument_required: info.arguments.required,
                })
                .collect(),
        },
        LanguageQuery::FeatureGroups => LanguageQueryResult::FeatureGroups {
            groups: analysis.pack_feature_groups(),
        },
        LanguageQuery::UnusedFiles => {
            let (files, scripts) = analysis.unused_files();
            let reason = salp_analysis::unused_file_reason(scripts);
            LanguageQueryResult::UnusedFiles {
                files: files
                    .into_iter()
                    .map(|file| salp_protocol::UnusedFile {
                        path: file.path,
                        kind: file.kind,
                        reason: reason.to_owned(),
                    })
                    .collect(),
                revision: analysis.project_revision(),
            }
        }
        LanguageQuery::FileReferences { path } => {
            validate_project_path(&path, "file references need a project-relative file path")?;
            let report = analysis
                .file_references(&path)
                .ok_or_else(|| invalid_query("project analysis is unavailable"))?;
            LanguageQueryResult::FileReferences {
                references: file_references(report, analysis.project_revision()),
            }
        }
        LanguageQuery::FeatureGroup { path, .. } => {
            let group = analysis
                .pack_feature_group(&path)
                .unwrap_or_else(|| FeatureGroup {
                    seed_path: Some(path),
                    seed_identifier: None,
                    members: Vec::new(),
                    connections: None,
                    duplicate: None,
                });
            LanguageQueryResult::FeatureGroup { group }
        }
        LanguageQuery::ModelAssets { path, .. } => LanguageQueryResult::ModelAssets {
            assets: analysis.pack_model_assets(&path),
        },
        LanguageQuery::FeatureVisual { path, .. } => LanguageQueryResult::FeatureVisual {
            visual: analysis.pack_feature_visual(&path),
        },
        LanguageQuery::FeatureCatalog { kind } => {
            if kind.is_empty() {
                return Err(invalid_query("feature catalogs need a kind"));
            }
            LanguageQueryResult::FeatureCatalog {
                entries: analysis.pack_feature_catalog(&kind),
            }
        }
        LanguageQuery::LightningFind {
            file_types,
            cache_key,
            matches,
            fetch_all,
            ..
        } => LanguageQueryResult::Paths {
            paths: analysis.lightning_paths(file_types, cache_key, matches, fetch_all),
        },
        LanguageQuery::LightningCacheData {
            file_type,
            path,
            cache_key,
            ..
        } => cache_result(
            analysis.lightning_data(file_type, path, cache_key.clone()),
            cache_key,
        ),
        LanguageQuery::SchemaValues { reference } => {
            if reference.is_empty() {
                return Err(invalid_query("schema values need a reference"));
            }
            LanguageQueryResult::SchemaValues {
                values: analysis.schema_values(&reference),
            }
        }
        LanguageQuery::Materials => LanguageQueryResult::Materials {
            materials: analysis.materials().resolve_all(),
        },
        LanguageQuery::TextureFiles { .. }
        | LanguageQuery::WorldBlocks { .. }
        | LanguageQuery::BiomeTints { .. } => {
            unreachable!("texture and block queries always answer layered")
        }
        LanguageQuery::BlockTextures { .. } => {
            return Err(invalid_query(
                "block textures answer off the session, not as a session query",
            ))
        }
        LanguageQuery::TranslationFiles => LanguageQueryResult::TranslationFiles {
            files: analysis
                .translation_files()
                .into_iter()
                .map(|file| TranslationFile {
                    uri: file.uri,
                    path: file.path,
                    locale: file.locale,
                })
                .collect(),
        },
        LanguageQuery::TranslationLookup { key } => {
            let entries = analysis
                .lookup_translations(&key)
                .into_iter()
                .map(|entry| TranslationEntry {
                    uri: entry.uri,
                    locale: entry.locale,
                    value: entry.value,
                    range: TextRange {
                        start: TextPosition {
                            line: entry.range.start.line,
                            character: entry.range.start.character,
                        },
                        end: TextPosition {
                            line: entry.range.end.line,
                            character: entry.range.end.character,
                        },
                    },
                })
                .collect();
            LanguageQueryResult::TranslationLookup { key, entries }
        }
    })
}

/// Answer a query without a language session: the layered queries answer
/// over `vanilla` alone, as they would under an empty project, so a vanilla
/// path answers the same before and after a project is indexed.
pub(crate) fn answer_without_session(
    query: LanguageQuery,
    vanilla: Option<&salp_bedrock::VanillaLayer>,
) -> Result<LanguageQueryResult, HostError> {
    validate_layered(&query)?;
    if !answers_layered(&query, true) {
        return Err(invalid_query("this query needs a language session"));
    }
    Ok(answer_over_layers(
        &salp_bedrock::Layers::new(None, vanilla),
        query,
    ))
}

fn answers_layered(query: &LanguageQuery, vanilla: bool) -> bool {
    use salp_protocol::QueryInputs;
    match query.inputs() {
        QueryInputs::Layers(_) => true,
        QueryInputs::OptionalLayers(_) => vanilla,
        _ => false,
    }
}

fn validate_layered(query: &LanguageQuery) -> Result<(), HostError> {
    let message = match query {
        LanguageQuery::FeatureGroup { path, .. } if path.is_empty() => "feature groups need a path",
        LanguageQuery::ModelAssets { path, .. } if path.is_empty() => "model assets need a path",
        LanguageQuery::FeatureVisual { path, .. } if path.is_empty() => {
            "feature visuals need a path"
        }
        LanguageQuery::LightningFind { file_types, .. }
            if file_types.is_empty() || file_types.iter().any(String::is_empty) =>
        {
            "lightning find needs file types"
        }
        LanguageQuery::LightningFind { cache_key, .. } if cache_key.is_empty() => {
            "lightning find needs a cache key"
        }
        LanguageQuery::LightningCacheData { file_type, .. } if file_type.is_empty() => {
            "lightning cache data needs a file type"
        }
        LanguageQuery::Definitions { path, .. } if path.is_empty() => "definitions need a path",
        LanguageQuery::BiomeTints { path, .. } if path.is_empty() => "biome tints need a path",
        _ => return Ok(()),
    };
    Err(invalid_query(message))
}

fn file_references(
    report: salp_analysis::FileReferenceReport,
    revision: u64,
) -> salp_protocol::FileReferences {
    let links = |links: Vec<salp_analysis::FileReferenceLink>| {
        links
            .into_iter()
            .map(|link| salp_protocol::FileReferenceLink {
                path: link.path,
                kind: link.kind,
                exists: link.exists,
                sites: link
                    .sites
                    .into_iter()
                    .map(|site| salp_protocol::FileReferenceSite {
                        range: site.range.map(|range| TextRange {
                            start: TextPosition {
                                line: range.start.line,
                                character: range.start.character,
                            },
                            end: TextPosition {
                                line: range.end.line,
                                character: range.end.character,
                            },
                        }),
                        value: site.value,
                    })
                    .collect(),
            })
            .collect()
    };
    salp_protocol::FileReferences {
        path: report.path,
        kind: report.kind,
        incoming: links(report.incoming),
        outgoing: links(report.outgoing),
        complete: report.complete,
        coverage: salp_analysis::FILE_REFERENCE_COVERAGE.to_owned(),
        revision,
    }
}

/// Layered go-to-definition (`Analysis::layered_definitions`) on the wire.
fn definitions(
    analysis: &Analysis,
    path: &str,
    position: TextPosition,
    vanilla: &salp_bedrock::VanillaLayer,
) -> Vec<salp_protocol::DefinitionLocation> {
    analysis
        .layered_definitions(path, (position.line, position.character), vanilla)
        .into_iter()
        .map(|(path, range)| salp_protocol::DefinitionLocation {
            path,
            range: TextRange {
                start: TextPosition {
                    line: range.start.line,
                    character: range.start.character,
                },
                end: TextPosition {
                    line: range.end.line,
                    character: range.end.character,
                },
            },
        })
        .collect()
}

/// A layered query (see `answers_layered`) over `layers`.
fn answer_over_layers(
    layers: &salp_bedrock::Layers<'_>,
    query: LanguageQuery,
) -> LanguageQueryResult {
    match query {
        LanguageQuery::FeatureGroup { path, .. } => LanguageQueryResult::FeatureGroup {
            group: layers.feature_group(&path),
        },
        LanguageQuery::ModelAssets { path, .. } => LanguageQueryResult::ModelAssets {
            assets: layers.model_assets(&path),
        },
        LanguageQuery::FeatureVisual { path, .. } => LanguageQueryResult::FeatureVisual {
            visual: salp_bedrock::feature_visual(layers, &path),
        },
        LanguageQuery::TextureFiles { references, .. } => LanguageQueryResult::TextureFiles {
            paths: references
                .iter()
                .map(|reference| layers.texture_file(reference))
                .collect(),
        },
        LanguageQuery::WorldBlocks { .. } => LanguageQueryResult::WorldBlocks {
            blocks: crate::world_blocks::layered(layers),
        },
        LanguageQuery::BiomeTints { path, .. } => LanguageQueryResult::BiomeTints {
            tints: layers.biome_tints(&path),
        },
        LanguageQuery::LightningFind {
            file_types,
            cache_key,
            matches,
            fetch_all,
            ..
        } => LanguageQueryResult::Paths {
            paths: layers.find_multiple(&file_types, &cache_key, &matches, fetch_all),
        },
        LanguageQuery::LightningCacheData {
            file_type,
            path,
            cache_key,
            ..
        } => cache_result(
            layers.cache_data(&file_type, path.as_deref(), cache_key.as_deref()),
            cache_key,
        ),
        query => unreachable!("{query:?} does not answer layered"),
    }
}

fn cache_result(
    mut data: std::collections::BTreeMap<String, Vec<String>>,
    cache_key: Option<String>,
) -> LanguageQueryResult {
    match cache_key {
        Some(key) => LanguageQueryResult::CacheValues {
            values: data.remove(&key).unwrap_or_default(),
        },
        None => LanguageQueryResult::CacheData { data },
    }
}

fn validate_project_path(path: &str, error: &str) -> Result<(), HostError> {
    if path.contains(['\\', ':']) || path.split('/').any(|part| part.is_empty() || part == "..") {
        return Err(invalid_query(error));
    }
    Ok(())
}

fn invalid_query(message: &str) -> HostError {
    crate::error::invalid(format!("invalid query: {message}"))
}

fn utf16_offset(source: &str, byte: usize) -> u32 {
    let byte = byte.min(source.len());
    let byte = (0..=byte)
        .rev()
        .find(|index| source.is_char_boundary(*index))
        .unwrap_or(0);
    source[..byte].encode_utf16().count() as u32
}

fn transformer_comment(comment: salp_analysis::SourceTransformerComment) -> TransformerComment {
    TransformerComment {
        start: utf16_offset(&comment.source, comment.range.start),
        end: utf16_offset(&comment.source, comment.range.end),
        error: comment.error,
        statements: comment
            .statements
            .into_iter()
            .map(|statement| TransformerStatementInfo {
                name: statement.name,
                arguments: statement.arguments,
                options: statement.options,
                argument_literals: statement.argument_literals,
                option_literals: statement.option_literals,
                start: utf16_offset(&comment.source, statement.range.start),
                end: utf16_offset(&comment.source, statement.range.end),
            })
            .collect(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn directives_say_how_their_values_are_written() {
        let mut analysis = Analysis::try_new().unwrap();
        let uri = "file:///BP/test.json";
        let source = "/* @demo<mode=a, quoted=\"42\", bare=42>(\"false\", false, \"\") */\n{}";
        analysis.open_document(uri.into(), "json".into(), 1, source.into(), true);
        let query = LanguageQuery::JsonTransformers { uri: uri.into() };
        let LanguageQueryResult::JsonTransformers {
            comment: Some(comment),
            ..
        } = answer(&analysis, query).unwrap()
        else {
            panic!("expected directives");
        };
        let statement = &comment.statements[0];
        assert_eq!(statement.arguments, ["false", "false", ""]);
        assert_eq!(statement.argument_literals, ["\"false\"", "false", "\"\""]);
        assert_eq!(statement.options["quoted"], "42");
        assert_eq!(statement.option_literals["quoted"], "\"42\"");
        assert_eq!(statement.option_literals["bare"], "42");
    }

    #[test]
    fn service_encodes_native_directive_spans_as_utf16_and_retains_recovered_statements() {
        let mut analysis = Analysis::try_new().unwrap();
        let uri = "file:///BP/test.json";
        let source = "/* 😀 @omit\n @import<broken>\n @extend(./base.json) */\n{}";
        analysis.open_document(uri.into(), "json".into(), 1, source.into(), true);
        let LanguageQueryResult::JsonTransformers {
            comment: Some(comment),
            catalog,
        } = answer(
            &analysis,
            LanguageQuery::JsonTransformers { uri: uri.into() },
        )
        .unwrap()
        else {
            panic!("expected directives");
        };
        assert_eq!(comment.start, 0);
        assert_eq!(
            comment.end as usize,
            source[..source.find("*/").unwrap() + 2]
                .encode_utf16()
                .count()
        );
        assert!(comment.error.is_some());
        assert_eq!(
            comment
                .statements
                .iter()
                .map(|statement| statement.name.as_str())
                .collect::<Vec<_>>(),
            ["omit", "extend"]
        );
        assert_eq!(comment.statements[0].start, 6);
        let import = catalog.iter().find(|entry| entry.name == "import").unwrap();
        assert_eq!(import.argument_kind, "path");
        assert!(import.argument_required);
        assert!(import
            .options
            .iter()
            .any(|option| option.name == "omit" && option.values == ["true", "false"]));
    }

    #[test]
    fn service_applies_optional_validation_flag_without_changing_model_order() {
        let mut analysis = Analysis::try_new().unwrap();
        let uri = "file:///BP/manifest.json";
        analysis.open_document(
            uri.into(),
            "json".into(),
            1,
            "{\"format_version\":2}".into(),
            true,
        );
        let model = |flag: Option<bool>| {
            let mut request = json!({"type":"jsonEditorModels", "uri":uri, "pointers":["", "/missing"], "recursive":false});
            if let Some(flag) = flag {
                request["skipValidation"] = flag.into();
            }
            let LanguageQueryResult::JsonEditorModels { models, .. } =
                answer(&analysis, serde_json::from_value(request).unwrap()).unwrap()
            else {
                panic!("expected models");
            };
            assert_eq!(models.len(), 2);
            serde_json::to_value(models[0].as_ref().unwrap()).unwrap()
        };
        let fast = model(Some(true));
        let mut validated = model(None);
        assert_eq!(fast["diagnostics"], json!([]));
        assert!(!validated["diagnostics"].as_array().unwrap().is_empty());
        validated["diagnostics"] = json!([]);
        assert_eq!(fast, validated);
        assert_eq!(model(Some(false)), model(None));
    }
}

#[cfg(test)]
mod feature_groups_wire_tests {
    use super::*;
    use salp_analysis::{WorkspaceFileEntry, WorkspaceSnapshot};

    #[test]
    fn all_groups_query_preserves_the_native_group_shape_over_the_wire() {
        let mut analysis = Analysis::try_new().unwrap();
        analysis.install_project(WorkspaceSnapshot {
            root_uri: "file:///salp/features".into(),
            config_source: r#"{"name":"Features","packs":{"behaviorPack":"BP"}}"#.into(),
            files: vec![WorkspaceFileEntry { bytes: None,
                path: "BP/entities/demo.json".into(),
                source: r#"{"format_version":"1.21.0","minecraft:entity":{"description":{"identifier":"demo:query"}}}"#.into(),
            }], revision: 0,
        }).unwrap();
        let query = serde_json::from_value(serde_json::json!({"type":"featureGroups"})).unwrap();
        let result = answer(&analysis, query).unwrap();
        let native = analysis.pack_feature_groups();
        let encoded = serde_json::to_value(result).unwrap();
        assert_eq!(encoded["type"], "featureGroups");
        assert_eq!(encoded["groups"], serde_json::to_value(native).unwrap());
        assert_eq!(encoded["groups"][0]["seedIdentifier"], "demo:query");
        assert_eq!(encoded["groups"][0]["members"][0]["role"], "seed");
    }
}

#[cfg(test)]
mod semantic_reference_tests {
    use super::*;
    use salp_analysis::{WorkspaceFileEntry, WorkspaceSnapshot};
    use salp_protocol::{ReferenceProvenance, ReferenceSymbolKind};

    fn fixture() -> (Analysis, String) {
        let entity = r#"{"note":"demo:cow",/* "demo:cow" stays */"format_version":"1.21.0","minecraft:entity":{"description":{"identifier"/*key*/:/*value*/"demo:\u0063ow"}}}"#.to_owned();
        let client = r#"{"format_version":"1.10.0","minecraft:client_entity":{"description":{"identifier":"demo:cow"}}}"#;
        let item = r#"{"format_version":"1.21.0","minecraft:item":{"description":{"identifier":"demo:cow"}}}"#;
        let mut analysis = Analysis::try_new().unwrap();
        analysis
            .install_project(WorkspaceSnapshot {
                root_uri: "file:///project".into(),
                config_source:
                    r#"{"name":"test","packs":{"behaviorPack":"BP","resourcePack":"RP"}}"#.into(),
                revision: 0,
                files: [
                    ("BP/entities/cow.json", entity.as_str()),
                    ("RP/entity/cow.json", client),
                    ("BP/items/cow.json", item),
                    ("BP/functions/spawn.mcfunction", "summon demo:cow ~ ~ ~\n"),
                    ("notes.txt", "demo:cow"),
                ]
                .into_iter()
                .map(|(path, source)| WorkspaceFileEntry {
                    bytes: None,
                    path: path.into(),
                    source: source.into(),
                })
                .collect(),
            })
            .unwrap();
        (analysis, entity)
    }
    fn query(
        analysis: &Analysis,
        source: &str,
        fallback: bool,
        offset: u32,
        limit: u32,
        revision: Option<u64>,
    ) -> Result<salp_protocol::SymbolReferencePage, HostError> {
        let result = answer(
            analysis,
            LanguageQuery::SymbolReferences {
                path: "BP/entities/cow.json".into(),
                position: TextPosition {
                    line: 0,
                    character: source.rfind("demo:").unwrap() as u32 + 2,
                },
                allow_text_fallback: fallback,
                offset,
                limit,
                expected_revision: revision,
            },
        )?;
        let LanguageQueryResult::SymbolReferences { page } = result else {
            panic!("expected reference page")
        };
        Ok(page)
    }
    #[test]
    fn file_references_locate_sites_and_flag_script_coverage() {
        let (mut analysis, _) = fixture();
        let references = |analysis: &Analysis, path: &str| {
            let LanguageQueryResult::FileReferences { references } = answer(
                analysis,
                LanguageQuery::FileReferences { path: path.into() },
            )
            .unwrap() else {
                panic!("expected file references")
            };
            references
        };
        let entity = references(&analysis, "BP/entities/cow.json");
        assert_eq!(entity.kind, "entity");
        assert!(entity.complete);
        assert_eq!(entity.revision, analysis.project_revision());
        // An entity's feature names its client half.
        let client = entity
            .outgoing
            .iter()
            .find(|link| link.path == "RP/entity/cow.json")
            .expect("the client entity is the other half");
        assert!(client.exists);
        let site = client.sites[0].range.as_ref().unwrap();
        assert_eq!(site.start.line, 0);
        assert_eq!(client.sites[0].value, "demo:cow");
        let client = references(&analysis, "RP/entity/cow.json");
        assert_eq!(client.incoming[0].path, "BP/entities/cow.json");
        assert!(answer(
            &analysis,
            LanguageQuery::FileReferences {
                path: "../outside.json".into()
            }
        )
        .is_err());

        // A script can name files at runtime.
        analysis.apply_workspace_file_change(
            "BP/scripts/main.js",
            Some("import { world } from '@minecraft/server';\n"),
            None,
        );
        analysis.commit_project_now();
        assert!(!references(&analysis, "BP/entities/cow.json").complete);
    }

    #[test]
    fn references_preserve_kinds_provenance_closed_sources_and_revision_paging() {
        let (mut analysis, source) = fixture();
        let before = analysis.project_revision();
        let page = query(&analysis, &source, false, 0, 1, None).unwrap();
        assert_eq!(page.kind, ReferenceSymbolKind::Typed);
        assert_eq!(page.total, 2);
        assert_eq!(page.hits.len(), 1);
        assert!(!page.complete);
        assert_eq!(page.next_offset, Some(1));
        assert_eq!(page.hits[0].provenance, ReferenceProvenance::Semantic);
        assert_eq!(page.hits[0].path, "BP/entities/cow.json");
        assert_eq!(
            page.hits[0].range.start.character,
            source.rfind("demo:").unwrap() as u32
        );
        assert_eq!(
            page.hits[0].range.end.character,
            source.rfind("demo:").unwrap() as u32 + r#"demo:\u0063ow"#.len() as u32
        );
        let next = query(&analysis, &source, false, 1, 1, Some(page.revision)).unwrap();
        assert_eq!(next.hits[0].path, "RP/entity/cow.json");
        assert!(next.complete);
        let with_text = query(&analysis, &source, true, 0, 100, None).unwrap();
        assert_eq!(with_text.total, 3);
        assert!(with_text
            .hits
            .iter()
            .any(|hit| hit.path.ends_with("spawn.mcfunction")
                && hit.provenance == ReferenceProvenance::TextFallback));
        assert!(!with_text
            .hits
            .iter()
            .any(|hit| hit.path == "BP/items/cow.json"));
        assert_eq!(analysis.project_revision(), before);
        assert!(analysis
            .document_info("file:///project/BP/entities/cow.json")
            .is_none());
        analysis.apply_workspace_file_change("RP/entity/cow.json", Some("{}"), None);
        analysis.commit_project_now();
        assert!(query(&analysis, &source, false, 1, 1, Some(page.revision)).is_err());
    }
    #[test]
    fn reference_pages_match_the_order_of_the_complete_report() {
        let (mut analysis, source) = fixture();
        let client = r#"{"format_version":"1.10.0","minecraft:client_entity":{"description":{"identifier":"demo:cow"}}}"#;
        for i in 0..15 {
            analysis.apply_workspace_file_change(
                &format!("RP/entity/é {i}.json"),
                Some(client),
                None,
            );
        }
        analysis.commit_project_now();
        for fallback in [false, true] {
            let all = query(&analysis, &source, fallback, 0, 500, None).unwrap();
            assert_eq!(all.total, 17 + u32::from(fallback));
            let mut hits = Vec::new();
            for offset in (0..all.total).step_by(4) {
                let page =
                    query(&analysis, &source, fallback, offset, 4, Some(all.revision)).unwrap();
                assert_eq!(page.total, all.total);
                assert_eq!(page.offset, offset);
                hits.extend(page.hits);
            }
            assert_eq!(hits, all.hits);
            let past = query(&analysis, &source, fallback, u32::MAX, 0, None).unwrap();
            assert_eq!(past.offset, all.total);
            assert!(past.complete && past.hits.is_empty());
        }
    }

    #[test]
    fn references_validate_scope_and_position_without_fabricating_nearest_symbols() {
        let (analysis, _) = fixture();
        for path in [
            "/tmp/file.json",
            "../secret",
            "BP/../../secret",
            "file:///etc/passwd",
        ] {
            assert!(answer(
                &analysis,
                LanguageQuery::SymbolReferences {
                    path: path.into(),
                    position: TextPosition {
                        line: 0,
                        character: 0
                    },
                    allow_text_fallback: true,
                    offset: 0,
                    limit: 100,
                    expected_revision: None
                }
            )
            .is_err());
        }
        let LanguageQueryResult::SymbolReferences { page } = answer(
            &analysis,
            LanguageQuery::SymbolReferences {
                path: "BP/entities/cow.json".into(),
                position: TextPosition {
                    line: 100,
                    character: 100,
                },
                allow_text_fallback: false,
                offset: 0,
                limit: 100,
                expected_revision: None,
            },
        )
        .unwrap() else {
            panic!("expected references")
        };
        assert_eq!(page.kind, ReferenceSymbolKind::Unavailable);
        assert!(page.hits.is_empty());
    }
}

#[cfg(test)]
mod closed_function_reference_regression {
    use super::*;
    #[test]
    fn closed_function_reference_resolves_the_call_target_before_document_fallback() {
        let mut analysis = Analysis::try_new().unwrap();
        analysis
            .install_project(salp_analysis::WorkspaceSnapshot {
                root_uri: "file:///project".into(),
                config_source: r#"{"name":"test","packs":{"behaviorPack":"BP"}}"#.into(),
                revision: 0,
                files: [
                    ("BP/functions/entry.mcfunction", "function demo/target\n"),
                    ("BP/functions/demo/target.mcfunction", "say target\n"),
                ]
                .into_iter()
                .map(|(path, source)| salp_analysis::WorkspaceFileEntry {
                    bytes: None,
                    path: path.into(),
                    source: source.into(),
                })
                .collect(),
            })
            .unwrap();
        let LanguageQueryResult::SymbolReferences { page } = answer(
            &analysis,
            LanguageQuery::SymbolReferences {
                path: "BP/functions/entry.mcfunction".into(),
                position: TextPosition {
                    line: 0,
                    character: 14,
                },
                allow_text_fallback: false,
                offset: 0,
                limit: 100,
                expected_revision: None,
            },
        )
        .unwrap() else {
            panic!("expected references")
        };
        assert_eq!(page.symbol.as_deref(), Some("demo/target"));
        assert_eq!(page.kind, salp_protocol::ReferenceSymbolKind::Function);
        assert_eq!(page.total, 2);
        assert!(page
            .hits
            .iter()
            .any(|hit| hit.path == "BP/functions/demo/target.mcfunction"));
        assert!(analysis
            .document_info("file:///project/BP/functions/entry.mcfunction")
            .is_none());
    }
}

fn semantic_query_uri(analysis: &Analysis, path: &str) -> Result<String, HostError> {
    validate_project_path(path, "semantic plans need a project-relative file path")?;
    analysis
        .project_file_uri(path)
        .ok_or_else(|| invalid_query("project analysis is unavailable"))
}
fn semantic_plan(plan: salp_analysis::SemanticEditPlan) -> salp_protocol::SemanticEditPlan {
    salp_protocol::SemanticEditPlan {
        revision: plan.revision,
        title: plan.title,
        changes: plan
            .changes
            .into_iter()
            .map(|change| salp_protocol::SemanticTextChange {
                path: change.path,
                expected_source: change.expected_source,
                source: change.source,
            })
            .collect(),
        resources: plan
            .resources
            .into_iter()
            .map(|operation| match operation {
                salp_analysis::SemanticResourceOperation::Rename { from, to } => {
                    salp_protocol::SemanticResourceOperation::Rename { from, to }
                }
                salp_analysis::SemanticResourceOperation::Create { path } => {
                    salp_protocol::SemanticResourceOperation::Create { path }
                }
                salp_analysis::SemanticResourceOperation::Delete { path } => {
                    salp_protocol::SemanticResourceOperation::Delete { path }
                }
            })
            .collect(),
        coverage: plan.coverage,
    }
}

#[cfg(test)]
mod semantic_plan_wire_tests {
    use super::*;
    #[test]
    fn rename_wire_plan_contains_exact_retained_sources_without_opening_a_document() {
        let source = r#"{"format_version":"1.21.0","minecraft:entity":{"description":{"identifier":"demo:cow"}}}"#;
        let mut analysis = Analysis::try_new().unwrap();
        analysis
            .install_project(salp_analysis::WorkspaceSnapshot {
                root_uri: "file:///project".into(),
                config_source: r#"{"name":"test","packs":{"behaviorPack":"BP"}}"#.into(),
                revision: 0,
                files: vec![salp_analysis::WorkspaceFileEntry {
                    bytes: None,
                    path: "BP/entities/cow.json".into(),
                    source: source.into(),
                }],
            })
            .unwrap();
        let revision = analysis.project_revision();
        let LanguageQueryResult::RenamePlan { plan } = answer(
            &analysis,
            LanguageQuery::RenamePlan {
                path: "BP/entities/cow.json".into(),
                position: TextPosition {
                    line: 0,
                    character: source.find("demo:cow").unwrap() as u32 + 2,
                },
                new_name: "demo:pig".into(),
            },
        )
        .unwrap() else {
            panic!("expected plan")
        };
        assert_eq!(plan.revision, revision);
        assert_eq!(plan.changes[0].expected_source.as_deref(), Some(source));
        assert_eq!(
            plan.changes[0].source,
            source.replace("demo:cow", "demo:pig")
        );
        assert_eq!(analysis.project_revision(), revision);
        assert!(analysis
            .document_info("file:///project/BP/entities/cow.json")
            .is_none());
        assert!(answer(
            &analysis,
            LanguageQuery::RenamePlan {
                path: "../outside.json".into(),
                position: TextPosition {
                    line: 0,
                    character: 1
                },
                new_name: "new".into()
            }
        )
        .is_err());
    }
}
