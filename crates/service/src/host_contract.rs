//! Shared host contract checks runnable against in-memory and native roots.

use std::sync::Arc;

use salp_fs::{MemFs, ProjectFs};
use salp_protocol::{
    BuildMode, HostCapability, HostError, Request, Response, SalpCapabilities, SearchQuery,
    SearchRequest,
};

use crate::host::{AdmittedProject, Host, HostConfig, HostFs, ProjectAdmit};
use crate::project::default_protocol_capabilities;
use crate::Service;

struct MemProjectHost {
    config: HostConfig,
    root: String,
    fs: Arc<MemFs>,
}

impl MemProjectHost {
    fn with_config(config: &str, files: &[(&str, &str)]) -> Self {
        let fs = MemFs::with_files(
            std::iter::once(("config.json", config.as_bytes())).chain(
                files
                    .iter()
                    .map(|(path, source)| (*path, source.as_bytes())),
            ),
        );
        Self {
            config: HostConfig {
                version: "test".into(),
                capabilities: SalpCapabilities {
                    version: "test".into(),
                    build: true,
                    session: true,
                    lsp: true,
                    file_system_access_required: false,
                    modes: vec![BuildMode::Debug, BuildMode::Production],
                },
                protocol_capabilities: default_protocol_capabilities(),
            },
            root: "/project".into(),
            fs: Arc::new(fs),
        }
    }
}

impl ProjectAdmit for MemProjectHost {
    fn admit_project(&self, root_path: &str) -> Result<AdmittedProject, HostError> {
        if root_path != self.root {
            return Err(HostError::new(
                salp_protocol::ErrorCode::NotFound,
                format!("unknown project root `{root_path}`"),
            ));
        }
        Ok(AdmittedProject::retained(
            root_path,
            self.fs.clone() as Arc<dyn ProjectFs>,
            root_path,
        ))
    }
}

impl HostFs for MemProjectHost {}

impl Host for MemProjectHost {
    fn now_millis(&self) -> u64 {
        0
    }

    fn config(&self) -> &HostConfig {
        &self.config
    }
    fn emit(&self, _event: salp_protocol::Event) {}
}

#[tokio::test]
async fn search_project_finds_overlay_text() {
    let host = MemProjectHost::with_config(
        r#"{"name":"Demo","packs":{"behavior":"BP"}}"#,
        &[("BP/demo.mcfunction", "say hello demo")],
    );
    let service = Service::new(host);
    let response = service
        .handle(Request::Search(SearchRequest::Search(
            salp_protocol::SearchProjectRequest {
                root_path: "/project".into(),
                overlays: vec![],
                query: SearchQuery {
                    pattern: "hello demo".into(),
                    ..SearchQuery::default()
                },
                live_revision: None,
            },
        )))
        .await
        .expect("search should succeed");

    let Response::Search(salp_protocol::SearchResponse::Matches { matches }) = response else {
        panic!("expected search response");
    };
    let matches = matches.into_matches();
    assert_eq!(matches.len(), 1);
    assert_eq!(matches[0].path, "BP/demo.mcfunction");
}

#[tokio::test]
async fn protocol_info_reports_bumped_version() {
    let host = MemProjectHost::with_config(r#"{"name":"Demo"}"#, &[]);
    let service = Service::new(host);
    let response = service
        .handle(Request::Project(
            salp_protocol::ProjectRequest::ProtocolInfo,
        ))
        .await
        .expect("protocol info");
    let Response::Project(salp_protocol::ProjectResponse::ProtocolInfo(info)) = response else {
        panic!("expected protocol info");
    };
    assert_eq!(info.protocol_version, salp_protocol::PROTOCOL_VERSION);
    assert!(info.capabilities.contains(&HostCapability::Search));
}

#[tokio::test]
async fn fs_read_text_round_trips() {
    let host = MemProjectHost::with_config(
        r#"{"name":"Demo","packs":{"behavior":"BP"}}"#,
        &[("BP/a.json", r#"{"ok":true}"#)],
    );
    let service = Service::new(host);
    let response = service
        .handle(Request::Fs(salp_protocol::FsRequest::ReadText(
            salp_protocol::ProjectPathRequest {
                root_path: "/project".into(),
                path: "BP/a.json".into(),
            },
        )))
        .await
        .expect("read text");
    let Response::Fs(salp_protocol::FsResponse::Text { contents }) = response else {
        panic!("expected text response");
    };
    assert!(contents.contains("\"ok\""));
}

#[tokio::test]
async fn parse_config_via_project_domain() {
    let host = MemProjectHost::with_config(r#"{"name":"Demo","namespace":"demo"}"#, &[]);
    let service = Service::new(host);
    let source = service
        .handle(Request::Fs(salp_protocol::FsRequest::ReadText(
            salp_protocol::ProjectPathRequest {
                root_path: "/project".into(),
                path: "config.json".into(),
            },
        )))
        .await
        .expect("read config");
    let Response::Fs(salp_protocol::FsResponse::Text { contents }) = source else {
        panic!("expected config text");
    };
    let response = service
        .handle(Request::Project(
            salp_protocol::ProjectRequest::ParseConfig(salp_protocol::SourceRequest {
                source: contents,
            }),
        ))
        .await
        .expect("parse config");
    let Response::Project(salp_protocol::ProjectResponse::Config(snapshot)) = response else {
        panic!("expected config snapshot");
    };
    assert_eq!(snapshot.namespace.as_deref(), Some("demo"));
}

#[tokio::test]
async fn stateless_language_routes_work_without_indexing_engines() {
    let host = MemProjectHost::with_config(r#"{"name":"Demo"}"#, &[]);
    let service = Service::new(host);
    let classified = service
        .handle(Request::Language(
            salp_protocol::LanguageRequest::ClassifyFiles(salp_protocol::ClassifyFilesRequest {
                files: [
                    ("RP/models/entity/boat.json", None),
                    ("arbitrary.json", Some(r#"{"minecraft:entity":{}}"#)),
                    ("arbitrary.json", None),
                ]
                .map(|(path, source)| salp_protocol::FileToClassify {
                    path: path.into(),
                    source: source.map(Into::into),
                })
                .into(),
            }),
        ))
        .await
        .expect("classify files without a project session");
    let Response::Language(salp_protocol::LanguageResponse::Classifications { kinds }) = classified
    else {
        panic!("expected classifications");
    };
    assert!(matches!(
        &kinds[..],
        [Some(_), Some(entity), None] if entity == "entity"
    ));

    let models = service
        .handle(Request::Language(
            salp_protocol::LanguageRequest::VanillaBlockModels,
        ))
        .await
        .expect("vanilla block models without a project session");
    let Response::Language(salp_protocol::LanguageResponse::BlockModels {
        geometries,
        templates,
    }) = models
    else {
        panic!("expected block models");
    };
    let geometries: serde_json::Value = serde_json::from_str(geometries.0.get()).unwrap();
    let templates: serde_json::Value = serde_json::from_str(templates.0.get()).unwrap();
    assert!(geometries.get("lantern").is_some());
    assert!(geometries.get("minecraft:geometry.cross").is_some());
    assert!(templates.get("anvil").is_some());

    let presentation = service
        .handle(Request::Language(
            salp_protocol::LanguageRequest::FeatureView,
        ))
        .await
        .expect("feature view without a project session");
    let Response::Language(salp_protocol::LanguageResponse::FeatureView { file_types }) =
        presentation
    else {
        panic!("expected file presentation");
    };
    assert_eq!(file_types["entity"].category, "Entities");
    assert_eq!(file_types["entity"].label, "Behavior");
    assert!(!file_types["entity"].show_file_name);
    assert_eq!(file_types["geometry"].folder_label, "Geometry Files");
    assert_eq!(
        file_types["animation"].group,
        file_types["clientAnimation"].group
    );
    assert_eq!(
        file_types["animationController"].group,
        file_types["clientAnimationController"].group
    );

    let parsed = service
        .handle(Request::Language(
            salp_protocol::LanguageRequest::ParseJsonc(salp_protocol::SourceRequest {
                source: r#"{"ok":true}"#.into(),
            }),
        ))
        .await
        .expect("parse jsonc");
    let Response::Language(salp_protocol::LanguageResponse::JsonBuffer { buffer }) = parsed else {
        panic!("expected a document buffer");
    };
    assert_eq!(
        &buffer[..],
        &salp_json::JsonDocument::parse(r#"{"ok":true}"#).to_buffer(false)[..]
    );
    let parsed = service
        .handle(Request::Language(
            salp_protocol::LanguageRequest::ParseTextureSet(salp_protocol::SourceRequest {
                source: r#"{"format_version":"1.16.100","minecraft:texture_set":{"color":"demo"}}"#
                    .into(),
            }),
        ))
        .await
        .expect("parse texture set");
    let Response::Language(salp_protocol::LanguageResponse::Json { value }) = parsed else {
        panic!("expected texture set document");
    };
    assert_eq!(value.0["layers"]["color"]["value"], "demo");
}

#[cfg(feature = "language")]
#[tokio::test]
async fn sources_are_formatted_with_the_indent_of_their_project() {
    use salp_protocol::{ErrorCode, FormatSourceRequest, LanguageRequest, LanguageResponse};

    let service = Service::new(MemProjectHost::with_config(r#"{"name":"Demo"}"#, &[]));
    let format = |path: &str, source: &str, config: Option<&str>| {
        service.handle(Request::Language(LanguageRequest::FormatSource(
            FormatSourceRequest {
                path: path.into(),
                source: source.into(),
                config: config.map(Into::into),
            },
        )))
    };
    let source = "{\n  \"a\": {\n    \"b\": [\n      1,\n      2\n    ]\n  }\n}\n";
    for (config, expected) in [
        (None, "{\n\t\"a\": {\n\t\t\"b\": [1, 2]\n\t}\n}\n"),
        (
            Some("not json"),
            "{\n\t\"a\": {\n\t\t\"b\": [1, 2]\n\t}\n}\n",
        ),
        (
            Some(r#"{"name":"Demo","salp":{"format":{"indent":4}}}"#),
            "{\n    \"a\": {\n        \"b\": [1, 2]\n    }\n}\n",
        ),
    ] {
        let Response::Language(LanguageResponse::Formatted { text }) =
            format("a.json", source, config).await.unwrap()
        else {
            panic!("expected formatted text");
        };
        assert_eq!(text.as_deref(), Some(expected));
    }
    let Response::Language(LanguageResponse::Formatted { text }) =
        format("a.lang", "a=b", None).await.unwrap()
    else {
        panic!("expected formatted text");
    };
    assert_eq!(text, None);
    let Response::Language(LanguageResponse::Formatted { text }) = format(
        "main.ts",
        "function f():number{return 1}",
        Some(r#"{"salp":{"format":{"indent":2}}}"#),
    )
    .await
    .unwrap() else {
        panic!("expected formatted script");
    };
    assert_eq!(
        text.as_deref(),
        Some("function f(): number {\n  return 1;\n}\n")
    );
    let invalid = "player.runCommand('tag  @s \\\n add demo');\n// 🦀\nconst x: = 1";
    let failure = format("main.ts", invalid, None).await.unwrap_err();
    assert_eq!(failure.code, ErrorCode::InvalidInput);
    assert!(failure.message.contains("line 4:"), "{failure:?}");
    let diagnostic = failure.diagnostic.unwrap();
    let source = diagnostic.source.unwrap();
    assert_eq!(source.name.as_deref(), Some("main.ts"));
    assert_eq!(source.text, invalid);
    assert_eq!(diagnostic.labels[0].offset, invalid.find('=').unwrap());
    let failure = format("a.json", "{", None).await.unwrap_err();
    assert_eq!(failure.code, ErrorCode::InvalidInput);
}

#[tokio::test]
async fn stateless_parser_errors_preserve_native_diagnostics_through_the_wire() {
    use salp_protocol::{ErrorCode, LanguageRequest, SourceRequest};

    let service = Service::new(MemProjectHost::with_config(r#"{"name":"Demo"}"#, &[]));
    for source in ["{\r\n  \"é🦀\" 1\r\n}", "{\r\n  \"é🦀\": "] {
        let syntax = salp_json::JsonDocument::parse_strict(source, None).unwrap_err();
        let range = syntax.range();
        for texture_set in [false, true] {
            let request = SourceRequest {
                source: source.into(),
            };
            let request = if texture_set {
                LanguageRequest::ParseTextureSet(request)
            } else {
                LanguageRequest::ParseJsonc(request)
            };
            let failure = service
                .handle(Request::Language(request))
                .await
                .unwrap_err();
            assert_eq!(failure.code, ErrorCode::InvalidInput);
            let expected = if texture_set {
                format!("bundled Bedrock data is invalid: {syntax}")
            } else {
                syntax.to_string()
            };
            assert_eq!(failure.message, expected);
            let encoded = serde_json::to_vec(&failure).unwrap();
            let decoded: HostError = serde_json::from_slice(&encoded).unwrap();
            assert_eq!(decoded, failure);
            let diagnostic = decoded.diagnostic.unwrap();
            assert_eq!(diagnostic.message, expected);
            assert_eq!(diagnostic.code.as_deref(), Some(syntax.issue.code()));
            assert_eq!(diagnostic.help.as_deref(), syntax.issue.help());
            assert_eq!(diagnostic.source.unwrap().text, source);
            assert_eq!(diagnostic.labels.len(), 1);
            assert_eq!(diagnostic.labels[0].offset, range.start);
            assert_eq!(diagnostic.labels[0].length, range.len());
            assert!(diagnostic.labels[0].label.is_some());
        }
    }
}

/// Shared MemFs script mirroring browser `BrowserHost` + Language session ops
/// (`OpenSession` → seed → `SendMessages` → dispose) used by wasm `dispatch`.
#[cfg(feature = "language")]
#[tokio::test]
async fn language_lsp_session_round_trip_on_memfs() {
    let host = MemProjectHost::with_config(
        r#"{"name":"Demo","namespace":"demo","targetVersion":"1.21.0","packs":{"behavior":"BP"}}"#,
        &[("BP/hello.molang", "math.sin(1)")],
    );
    let service = Service::new(host);

    let opened = service
        .handle(Request::Language(
            salp_protocol::LanguageRequest::OpenSession(salp_protocol::LspOpenRequest {
                path: "/project".into(),
                root_uri: Some("file:///salp/workspace".into()),
            }),
        ))
        .await
        .expect("open language session");
    let Response::Language(salp_protocol::LanguageResponse::SessionOpened(opened)) = opened else {
        panic!("expected sessionOpened");
    };
    assert_eq!(opened.root_uri, "file:///salp/workspace");

    service
        .handle(Request::Language(
            salp_protocol::LanguageRequest::AwaitWorkspaceSeed(salp_protocol::SessionIdRequest {
                session_id: opened.session_id.clone(),
            }),
        ))
        .await
        .expect("await workspace seed");

    let messages = service
        .handle(Request::Language(
            salp_protocol::LanguageRequest::SendMessages(salp_protocol::LspSendRequest {
                session_id: opened.session_id.clone(),
                messages: vec![serde_json::json!({
                    "jsonrpc": "2.0",
                    "id": 1,
                    "method": "initialize",
                    "params": { "capabilities": {} }
                })
                .to_string()
                .into_bytes()
                .into()],
            }),
        ))
        .await
        .expect("send initialize");
    let Response::Language(salp_protocol::LanguageResponse::Messages(batch)) = messages else {
        panic!("expected messages");
    };
    // The initialize response, then the extension languages the server reads.
    assert_eq!(batch.messages.len(), 2);
    let languages: serde_json::Value = serde_json::from_slice(&batch.messages[1]).unwrap();
    assert_eq!(languages["method"], salp_lsp::LANGUAGES_NOTIFICATION);

    service
        .handle(Request::Fs(salp_protocol::FsRequest::ReadText(
            salp_protocol::ProjectPathRequest {
                root_path: "/project".into(),
                path: "BP/hello.molang".into(),
            },
        )))
        .await
        .expect("fs read through same MemFs host");

    service
        .handle(Request::Search(SearchRequest::Search(
            salp_protocol::SearchProjectRequest {
                root_path: "/project".into(),
                overlays: vec![],
                query: SearchQuery {
                    pattern: "math.sin".into(),
                    ..SearchQuery::default()
                },
                live_revision: None,
            },
        )))
        .await
        .expect("search through same MemFs host");

    service
        .handle(Request::Language(
            salp_protocol::LanguageRequest::DisposeSession(salp_protocol::SessionIdRequest {
                session_id: opened.session_id,
            }),
        ))
        .await
        .expect("dispose language session");
}

#[cfg(feature = "world")]
#[tokio::test]
async fn world_create_level_dat_and_structure_round_trip() {
    let host = MemProjectHost::with_config(r#"{"name":"Demo"}"#, &[]);
    let service = Service::new(host);
    let level = service
        .handle(Request::World(salp_protocol::WorldRequest::CreateLevelDat(
            salp_protocol::WorldLevelDatRequest {
                level_name: "Demo".into(),
                generator: salp_protocol::WorldGenerator::Void,
            },
        )))
        .await
        .expect("create level.dat");
    assert!(matches!(
        level,
        Response::World(salp_protocol::WorldResponse::LevelDatCreated { .. })
    ));

    let created = service
        .handle(Request::World(
            salp_protocol::WorldRequest::CreateStructure(salp_protocol::StructureCreateRequest {
                size: [1, 1, 1],
                initial_block: None,
            }),
        ))
        .await
        .expect("create structure");
    let Response::World(salp_protocol::WorldResponse::StructureBytes { contents }) = created else {
        panic!("expected structure bytes");
    };
    let opened = service
        .handle(Request::World(
            salp_protocol::WorldRequest::OpenStructureSession { contents },
        ))
        .await
        .expect("open structure session");
    let Response::World(salp_protocol::WorldResponse::StructureSession(opened)) = opened else {
        panic!("expected structure session");
    };
    service
        .handle(Request::World(
            salp_protocol::WorldRequest::CloseStructureSession(salp_protocol::SessionIdRequest {
                session_id: opened.session_id,
            }),
        ))
        .await
        .expect("close structure session");
}

#[cfg(feature = "build")]
#[tokio::test]
async fn open_apply_build_session_on_memfs() {
    let host = MemProjectHost::with_config(
        r#"{"name":"Demo","namespace":"demo","targetVersion":"1.21.0","packs":{"behavior":"BP"}}"#,
        &[("BP/hello.molang", "math.sin(1)")],
    );
    let service = Service::new(host);

    let opened = service
        .handle(Request::Build(salp_protocol::BuildRequest::OpenSession(
            salp_protocol::BuildSessionOpenRequest {
                path: "/project".into(),
                config_path: None,
                options: salp_protocol::BuildOptions {
                    saved_only: None,
                    mode: Some(BuildMode::Debug),
                    strict: None,
                    profile: None,
                    targets: Some(vec!["out".into()]),
                    timings: None,
                    no_cache: None,
                    overwrite: None,
                    memory_outputs: None,
                },
            },
        )))
        .await
        .expect("open session");
    let Response::Build(salp_protocol::BuildResponse::SessionOpened(opened)) = opened else {
        panic!("expected session opened");
    };

    let delta = service
        .handle(Request::Build(salp_protocol::BuildRequest::ApplyChanges(
            salp_protocol::BuildSessionChangesRequest {
                session_id: opened.session_id.clone(),
                changes: vec![salp_protocol::SessionChange::Entry {
                    path: "BP/hello.molang".into(),
                    kind: Some(salp_protocol::ChangeKind::Overlay),
                    source: Some("math.cos(2)".into()),
                    bytes: None,
                }],
            },
        )))
        .await
        .expect("apply changes");
    assert!(matches!(
        delta,
        Response::Build(salp_protocol::BuildResponse::SourceDelta(_))
    ));

    let built = service
        .handle(Request::Build(salp_protocol::BuildRequest::BuildSession(
            opened.session_id.clone().into(),
        )))
        .await
        .expect("build session");
    assert!(matches!(
        built,
        Response::Build(salp_protocol::BuildResponse::Stats(_))
    ));

    service
        .handle(Request::Build(salp_protocol::BuildRequest::DisposeSession(
            salp_protocol::BuildSessionRequest {
                session_id: opened.session_id,
            },
        )))
        .await
        .expect("dispose session");
}

#[tokio::test]
async fn service_errors_preserve_typed_wire_context() {
    let host = MemProjectHost::with_config(r#"{"name":"Demo","packs":{"behavior":"BP"}}"#, &[]);
    let error = Service::new(host)
        .handle(Request::Fs(salp_protocol::FsRequest::ReadText(
            salp_protocol::ProjectPathRequest {
                root_path: "/project".into(),
                path: "BP/missing.json".into(),
            },
        )))
        .await
        .unwrap_err();
    assert_eq!(error.code, salp_protocol::ErrorCode::NotFound);
    assert_eq!(error.paths, ["BP/missing.json"]);
    let encoded = serde_json::to_value(&error).unwrap();
    assert_eq!(encoded["paths"], serde_json::json!(["BP/missing.json"]));
    assert!(encoded.get("details").is_none());
    let decoded: salp_protocol::HostError = serde_json::from_value(encoded).unwrap();
    assert_eq!(decoded, error);
}
