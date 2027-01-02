//! Language domain: stateless parsing helpers plus LSP session lifecycle.

use salp_bedrock_catalog::BedrockCatalog;
use salp_bedrock_data::BedrockDataHandle;
use salp_protocol::{
    FeatureViewPresentation, HostError, JsonDocument, LanguageRequest, LanguageResponse, RawJson,
};

use crate::error;
use crate::host::Host;
use crate::Service;

/// The vanilla block models, read from the bundle on each request: clients
/// keep the reply, so holding the models here would only double them.
fn vanilla_block_models() -> Result<RawJson, HostError> {
    let data = BedrockDataHandle::current().map_err(error::internal)?;
    data.read_block_models()
        .map(RawJson)
        .map_err(error::internal)
}

pub(crate) async fn handle<H: Host>(
    service: &Service<H>,
    request: LanguageRequest,
) -> Result<LanguageResponse, HostError> {
    match request {
        LanguageRequest::ClassifyFiles(req) => {
            let catalog = BedrockCatalog::bundled().map_err(error::internal)?;
            let kinds = req
                .files
                .iter()
                .map(|file| {
                    catalog
                        .classify(&file.path, file.source.as_deref().unwrap_or_default())
                        .map(str::to_owned)
                })
                .collect();
            Ok(LanguageResponse::Classifications { kinds })
        }
        LanguageRequest::VanillaBlockModels => Ok(LanguageResponse::BlockModels {
            models: vanilla_block_models()?,
        }),
        LanguageRequest::FeatureView => {
            let catalog = BedrockCatalog::bundled().map_err(error::internal)?;
            let file_types = catalog
                .file_feature_views()
                .map(|(kind, view)| {
                    (
                        kind.to_owned(),
                        FeatureViewPresentation {
                            category: view.category.clone(),
                            group: view.group.clone(),
                            label: view.label.clone(),
                            folder_label: view.folder_label.clone(),
                            show_file_name: view.show_file_name,
                        },
                    )
                })
                .collect();
            Ok(LanguageResponse::FeatureView { file_types })
        }
        LanguageRequest::ParseJsonc(req) => {
            // One arena parse; the caller reads values from the buffer on
            // demand instead of receiving a serialized value tree.
            let document = salp_json::JsonDocument::parse(req.source);
            if let Some(syntax) = salp_json::JsonParseError::from_document(&document, None) {
                return Err(error::syntax(syntax));
            }
            Ok(LanguageResponse::JsonBuffer {
                buffer: document.to_buffer(false).into(),
            })
        }
        #[cfg(feature = "language")]
        LanguageRequest::FormatSource(req) => {
            // A config that cannot be read right now must not hold up the file.
            let indent = req
                .config
                .and_then(|config| salp_project_config::parse_indent(&config).ok())
                .unwrap_or_default();
            let text = salp_analysis::format_source(&req.path, &req.source, indent)
                .map_err(error::syntax)?;
            Ok(LanguageResponse::Formatted { text })
        }
        LanguageRequest::ParseTextureSet(req) => {
            let catalog = BedrockCatalog::bundled().map_err(error::internal)?;
            let document = catalog
                .parse_texture_set(&req.source)
                .map_err(error::catalog)?;
            let value = serde_json::to_value(document).map_err(error::internal)?;
            Ok(LanguageResponse::Json {
                value: JsonDocument(value),
            })
        }
        #[cfg(feature = "language")]
        LanguageRequest::OpenSession(req) => {
            let root_uri = req.root_uri.filter(|value| !value.trim().is_empty());
            let (session_id, root_uri) = service
                .state
                .languages
                .open_session(&service.host, req.path, root_uri)
                .await?;
            Ok(LanguageResponse::SessionOpened(
                salp_protocol::LspSessionOpen {
                    session_id,
                    root_uri,
                },
            ))
        }
        #[cfg(feature = "language")]
        LanguageRequest::AwaitWorkspaceSeed(req) => {
            service.state.languages.await_seed(req.session_id).await?;
            Ok(LanguageResponse::Empty)
        }
        #[cfg(feature = "language")]
        LanguageRequest::SendMessages(req) => service
            .state
            .languages
            .send_batch_with_types(&service.host, req.session_id, req.messages)
            .await
            .map(LanguageResponse::Messages),
        #[cfg(feature = "language")]
        LanguageRequest::PollDiagnostics(req) => service
            .state
            .languages
            .messages(
                &service.host,
                req.session_id,
                crate::lsp_sessions::MessagePoll::Once {
                    force: req.force.unwrap_or(false),
                },
            )
            .await
            .map(LanguageResponse::Diagnostics),
        #[cfg(feature = "language")]
        LanguageRequest::AwaitMessages(req) => service
            .state
            .languages
            .messages(
                &service.host,
                req.session_id,
                crate::lsp_sessions::MessagePoll::Wait,
            )
            .await
            .map(LanguageResponse::Messages),
        #[cfg(all(feature = "language", not(target_arch = "wasm32")))]
        LanguageRequest::NextOutsideChanges(req) => service
            .state
            .languages
            .next_outside_changes(&service.host, &req.session_id)
            .await
            .map(LanguageResponse::OutsideChanges),
        #[cfg(all(feature = "language", target_arch = "wasm32"))]
        LanguageRequest::NextOutsideChanges(_) => {
            Err(HostError::unsupported("Browsers cannot follow files"))
        }
        #[cfg(feature = "language")]
        LanguageRequest::Query(req) => {
            use salp_protocol::QueryInputs;
            let version = match req.query.inputs() {
                QueryInputs::BlockTextures => return block_textures(service, req).await,
                QueryInputs::Document | QueryInputs::Project => None,
                QueryInputs::Definitions(version) => Some(version),
                QueryInputs::Layers(version) | QueryInputs::OptionalLayers(version) => version,
            };
            let vanilla = vanilla_layer(service, version).await;
            let result = match req.session_id {
                Some(session_id) => {
                    service
                        .state
                        .languages
                        .query_layered(&service.host, session_id, req.query, vanilla)
                        .await?
                }
                None => {
                    let query = req.query;
                    service
                        .host()
                        .spawn_blocking(move || {
                            crate::lsp_sessions::answer_without_session(query, vanilla.as_deref())
                        })
                        .await?
                }
            };
            Ok(LanguageResponse::QueryResult { result })
        }
        #[cfg(feature = "language")]
        LanguageRequest::ApplyWorkspaceFileChange(req) => {
            let mut batch = service
                .state
                .languages
                .apply_file_changes(&service.host, req.session_id.clone(), vec![req.change])
                .await?;
            service
                .state
                .languages
                .schedule_types(&service.host, &req.session_id, &mut batch)
                .await?;
            Ok(LanguageResponse::Messages(batch))
        }
        #[cfg(feature = "language")]
        LanguageRequest::ApplyWorkspaceFileChanges(req) => {
            let mut batch = service
                .state
                .languages
                .apply_file_changes(&service.host, req.session_id.clone(), req.changes)
                .await?;
            service
                .state
                .languages
                .schedule_types(&service.host, &req.session_id, &mut batch)
                .await?;
            Ok(LanguageResponse::Messages(batch))
        }
        #[cfg(feature = "language")]
        LanguageRequest::SetWorkspaceSnapshot(req) => {
            let mut batch = service
                .state
                .languages
                .set_wire_snapshot(req.session_id.clone(), req.snapshot)
                .await?;
            service
                .state
                .languages
                .schedule_types(&service.host, &req.session_id, &mut batch)
                .await?;
            Ok(LanguageResponse::Messages(batch))
        }
        #[cfg(feature = "language")]
        LanguageRequest::DisposeSession(req) => {
            service
                .state
                .languages
                .dispose_session(req.session_id)
                .await?;
            Ok(LanguageResponse::Empty)
        }
        #[cfg(feature = "language")]
        LanguageRequest::ScriptModules(req) => {
            service
                .state
                .languages
                .script_modules(&service.host, &req.session_id, req.update)
                .await
        }
        #[cfg(feature = "language")]
        LanguageRequest::AssembleJigsaw(req) => {
            let mut sources = service
                .state
                .languages
                .jigsaw_preview_sources(&req.session_id, &req.source_path)
                .await?;
            let result = service
                .host()
                .spawn_blocking(move || {
                    for overlay in req.overlays {
                        sources.overlay(
                            &overlay.path,
                            std::sync::Arc::from(overlay.bytes.into_vec()),
                        );
                    }
                    let result = sources
                        .assemble(&req.source_path, u64::from(req.seed), req.max_depth)
                        .map_err(error::internal)?;
                    crate::structure_wire::jigsaw_preview_wire(
                        result,
                        sources.related_paths.clone(),
                    )
                })
                .await?;
            Ok(LanguageResponse::Jigsaw(result))
        }
        #[cfg(not(feature = "language"))]
        LanguageRequest::AssembleJigsaw(_)
        | LanguageRequest::ScriptModules(_)
        | LanguageRequest::FormatSource(_)
        | LanguageRequest::OpenSession(_)
        | LanguageRequest::AwaitWorkspaceSeed(_)
        | LanguageRequest::SendMessages(_)
        | LanguageRequest::PollDiagnostics(_)
        | LanguageRequest::AwaitMessages(_)
        | LanguageRequest::NextOutsideChanges(_)
        | LanguageRequest::Query(_)
        | LanguageRequest::ApplyWorkspaceFileChange(_)
        | LanguageRequest::ApplyWorkspaceFileChanges(_)
        | LanguageRequest::SetWorkspaceSnapshot(_)
        | LanguageRequest::DisposeSession(_) => {
            let _ = service;
            Err(error::not_compiled("language"))
        }
    }
}

/// Convert wire-owned strings once; all analysis consumers share these
/// allocations. Text equal to what the session already `held` reuses that
/// allocation instead of copying the wire string.
#[cfg(feature = "language")]
pub(crate) fn workspace_snapshot(
    snapshot: salp_protocol::LspWorkspaceSnapshot,
    held: impl Fn(&str) -> Option<salp_revision::Revision>,
) -> salp_analysis::WorkspaceSnapshot {
    salp_analysis::WorkspaceSnapshot {
        root_uri: snapshot.root_uri,
        config_source: snapshot.config_source,
        files: snapshot
            .files
            .into_iter()
            .map(|file| {
                let source = held(&file.path)
                    .filter(|held| held.equals(&file.source))
                    .unwrap_or_else(|| file.source.into());
                salp_analysis::WorkspaceFileEntry {
                    bytes: None,
                    path: file.path,
                    source,
                }
            })
            .collect(),
        revision: snapshot.revision,
    }
}
/// Block texture tiles decode off the session; only the pack layer
/// snapshot waits for it.
#[cfg(feature = "language")]
async fn block_textures<H: Host>(
    service: &crate::Service<H>,
    request: salp_protocol::LspQueryRequest,
) -> Result<LanguageResponse, HostError> {
    let salp_protocol::LanguageQuery::BlockTextures {
        frames,
        sheets,
        tile,
        overlays,
        vanilla,
    } = request.query
    else {
        unreachable!("only block texture queries answer here");
    };
    #[cfg(feature = "vanilla")]
    {
        let textures = crate::block_textures::answer(
            service,
            request.session_id,
            crate::block_textures::BlockTextureQuery {
                frames,
                sheets,
                tile,
                overlays,
                vanilla,
            },
        )
        .await?;
        Ok(LanguageResponse::QueryResult {
            result: salp_protocol::LanguageQueryResult::BlockTextures { textures },
        })
    }
    #[cfg(not(feature = "vanilla"))]
    {
        let _ = (
            service,
            request.session_id,
            frames,
            sheets,
            tile,
            overlays,
            vanilla,
        );
        Err(HostError::unsupported(
            "block textures need the vanilla feature",
        ))
    }
}

/// The vanilla release a query layers under the project. Vanilla packs are
/// optional: a release that is not installed answers from the project alone.
#[cfg(feature = "language")]
async fn vanilla_layer<H: Host>(
    service: &crate::Service<H>,
    version: Option<&salp_protocol::VanillaVersion>,
) -> Option<std::sync::Arc<salp_bedrock::VanillaLayer>> {
    let version = version?;
    #[cfg(feature = "vanilla")]
    {
        crate::vanilla::layer(&service.host, &service.state.vanilla, version)
            .await
            .ok()
    }
    #[cfg(not(feature = "vanilla"))]
    {
        let _ = (service, version);
        None
    }
}

#[cfg(all(test, feature = "language"))]
mod tests {
    #[test]
    fn wire_snapshot_enters_analysis_with_one_shared_source_owner() {
        let text = "{\r\n  \"é🦀\": true\r\n}";
        let wire: salp_protocol::LspWorkspaceSnapshot = serde_json::from_value(serde_json::json!({
            "rootUri": "file:///workspace/", "configSource": "{\r\n}", "revision": 29,
            "files": [{"path": "BP/entities/demo.json", "source": text}],
        }))
        .unwrap();
        let held: salp_revision::Revision = text.into();
        let reused = super::workspace_snapshot(wire.clone(), |_| Some(held.clone()));
        assert!(reused.files[0].source.same(&held));
        let native = super::workspace_snapshot(wire, |_| None).normalized();
        assert_eq!(native.root_uri, "file:///workspace");
        assert_eq!(native.config_source, "{\r\n}");
        assert_eq!(native.revision, 29);
        assert_eq!(native.files[0].path, "BP/entities/demo.json");
        assert_eq!(&*native.files[0].source, text);
        let source = native.files[0].source.clone();
        assert!(source.same(&native.clone().files[0].source));
    }
}
