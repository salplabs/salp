use crate::{test_support::MemHost, Service};
use salp_protocol::{
    frame, Request, Response, SessionIdRequest, StructureCreateRequest, WorldRequest, WorldResponse,
};

/// Sends `request` the way host transports do: as a frame in both directions.
async fn framed(service: &Service<MemHost>, request: Request) -> Response {
    let request = frame::decode(&frame::encode(&request).unwrap()).unwrap();
    let response = service.handle(request).await.unwrap();
    frame::decode(&frame::encode(&response).unwrap()).unwrap()
}

#[tokio::test]
async fn structures_round_trip_as_frame_blobs() {
    let service = Service::new(MemHost::new(&[]));
    let created = framed(
        &service,
        Request::World(WorldRequest::CreateStructure(StructureCreateRequest {
            size: [2, 3, 4],
            initial_block: None,
        })),
    )
    .await;
    let Response::World(WorldResponse::StructureBytes { contents }) = created else {
        panic!("expected structure bytes")
    };
    let parsed = framed(
        &service,
        Request::World(WorldRequest::ParseStructure {
            contents: contents.clone(),
        }),
    )
    .await;
    assert!(matches!(
        parsed,
        Response::World(WorldResponse::Structure(_))
    ));
    let opened = framed(
        &service,
        Request::World(WorldRequest::OpenStructureSession { contents }),
    )
    .await;
    let Response::World(WorldResponse::StructureSession(session)) = opened else {
        panic!("expected session")
    };
    assert!(
        !session.scene.is_empty(),
        "the scene arrives with the session"
    );
    let saved = framed(
        &service,
        Request::World(WorldRequest::SaveStructureSession(SessionIdRequest {
            session_id: session.session_id.clone(),
        })),
    )
    .await;
    let Response::World(WorldResponse::StructureBytes { contents }) = saved else {
        panic!("expected saved bytes")
    };
    assert_eq!(
        salp_bedrock_formats::McStructureDocument::from_bytes(&contents)
            .unwrap()
            .compact_preview()
            .size,
        salp_bedrock_formats::McStructureSize { x: 2, y: 3, z: 4 }
    );
    service
        .handle(Request::World(WorldRequest::CloseStructureSession(
            SessionIdRequest {
                session_id: session.session_id,
            },
        )))
        .await
        .unwrap();
}

#[tokio::test]
async fn malformed_structure_bytes_are_rejected() {
    let service = Service::new(MemHost::new(&[]));
    assert!(service
        .handle(Request::World(WorldRequest::ApplyStructureEdits {
            contents: vec![0xff, 0, 0x80].into(),
            edits: vec![]
        }))
        .await
        .is_err());
}
