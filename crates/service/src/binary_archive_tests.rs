use crate::{test_support::MemHost, Service};
use salp_protocol::{ExportRequest, FsRequest, ProjectImportRequest, Request, Response};

const PROJECT: [(&str, &str); 2] = [
    (
        "config.json",
        r#"{"name":"Demo","packs":{"behavior":"BP"}}"#,
    ),
    (
        "BP/manifest.json",
        r#"{"format_version":2,"header":{"name":"Behavior","uuid":"11111111-1111-4111-8111-111111111111","version":[1,0,0]},"modules":[{"type":"data","uuid":"aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa","version":[1,0,0]}]}"#,
    ),
];

#[tokio::test]
async fn mcaddon_import_reads_frame_blob_bytes() {
    let source = salp_fs::MemFs::with_files(PROJECT);
    let bytes = salp_project::create_mcaddon(&source, camino::Utf8Path::new(""))
        .await
        .unwrap();
    let destination = tempfile::tempdir().unwrap();
    let service = Service::new(MemHost::new(&[]));
    // The archive crosses the transport as a frame blob, never as base64.
    let frame = salp_protocol::frame::encode(&Request::Fs(FsRequest::ImportMcaddon(
        ProjectImportRequest {
            root_path: destination.path().to_str().unwrap().to_owned(),
            destination: String::new(),
            bytes: bytes.clone().into(),
        },
    )))
    .unwrap();
    assert!(frame.ends_with(&bytes));
    let response = service
        .handle(salp_protocol::frame::decode(&frame).unwrap())
        .await
        .unwrap();
    assert!(matches!(
        response,
        Response::Fs(salp_protocol::FsResponse::Paths { .. })
    ));
}

#[tokio::test]
async fn export_project_returns_raw_archive_bytes() {
    let host = MemHost::new(&PROJECT);
    let service = Service::new(host);
    let response = service
        .handle(Request::Build(salp_protocol::BuildRequest::Export(
            ExportRequest {
                path: "/project".into(),
                channel: Some("local".into()),
                ..ExportRequest::default()
            },
        )))
        .await
        .unwrap();
    let Response::Build(salp_protocol::BuildResponse::Exported(result)) = response else {
        panic!("expected archives");
    };
    let bytes = result.exports[0].archives[0].bytes.clone();
    assert!(!bytes.is_empty(), "exported archive must contain zip bytes");
    let frame = salp_protocol::frame::encode(&result).unwrap();
    assert!(frame.ends_with(&bytes), "the archive travels as a raw blob");
}
