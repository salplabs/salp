//! Structure parsing and retained editing helpers.

use super::*;
use salp_protocol::Blob;

pub(crate) fn parse_mcstructure(
    bytes: &[u8],
) -> Result<salp_bedrock_formats::StructurePreviewWire, HostError> {
    Ok(McStructureDocument::from_bytes(bytes)
        .map_err(crate::error::structure)?
        .compact_preview())
}

pub fn create_mcstructure(
    request: salp_protocol::StructureCreateRequest,
) -> Result<Vec<u8>, HostError> {
    let document = McStructureDocument::create(
        salp_bedrock_formats::McStructureSize {
            x: request.size[0],
            y: request.size[1],
            z: request.size[2],
        },
        request
            .initial_block
            .as_ref()
            .map(salp_bedrock_formats::McStructureBlock::try_from)
            .transpose()
            .map_err(crate::error::invalid)?
            .unwrap_or_else(salp_bedrock_formats::McStructureBlock::air),
    )
    .map_err(crate::error::structure)?;
    document.to_bytes().map_err(crate::error::structure)
}

/// Split inputs into block edits and the connector edits that follow them.
fn split_edits(
    inputs: &[salp_protocol::StructureEditInput],
) -> Result<(Vec<StructureEdit>, Vec<StructureConnectorEdit>), HostError> {
    // A jigsaw-only edit keeps the block that is already there.
    let edits = inputs
        .iter()
        .filter(|input| input.jigsaw.is_none() || input.block.is_some())
        .map(StructureEdit::try_from)
        .collect::<Result<_, _>>()
        .map_err(crate::error::invalid)?;
    let connectors = inputs
        .iter()
        .filter_map(|input| {
            input.jigsaw.as_ref().map(|patch| StructureConnectorEdit {
                x: input.x,
                y: input.y,
                z: input.z,
                patch: patch.clone(),
            })
        })
        .collect();
    Ok((edits, connectors))
}

pub(crate) fn apply_mcstructure_edits(
    bytes: &[u8],
    inputs: &[salp_protocol::StructureEditInput],
) -> Result<Vec<u8>, HostError> {
    let (edits, connectors) = split_edits(inputs)?;
    let mut document = McStructureDocument::from_bytes(bytes).map_err(crate::error::structure)?;
    document
        .apply_edits(&edits)
        .map_err(crate::error::structure)?;
    document
        .apply_connectors(&connectors)
        .map_err(crate::error::structure)?;
    document.to_bytes().map_err(crate::error::structure)
}

pub(crate) fn open_mcstructure_session(
    state: &WorldStores,
    bytes: &[u8],
) -> Result<McStructureSessionOpen, HostError> {
    let session_id = format!(
        "mcstructure-{}",
        state
            .structure_sessions
            .next_id
            .fetch_add(1, Ordering::Relaxed)
    );
    let reservation = state
        .structure_sessions
        .sessions
        .reserve(session_id.clone())
        .map_err(|error| match error {
            RegistryError::Capacity => crate::error::invalid(
                "too many open mcstructure sessions; close an editor tab first",
            ),
            error => error.into(),
        })?;
    let session =
        salp_bedrock_formats::McStructureSession::open(bytes).map_err(crate::error::structure)?;
    let snapshot = session.scene_header();
    let bytes = salp_bedrock_formats::encode_structure_scene_snapshot(&snapshot)
        .map_err(crate::error::internal)?;
    reservation.publish(Mutex::new(session))?;
    Ok(McStructureSessionOpen {
        session_id,
        scene: bytes.into(),
    })
}

pub(crate) fn load_mcstructure_session_regions(
    state: &WorldStores,
    request: salp_protocol::StructureSessionRegionsRequest,
) -> Result<Option<Blob>, HostError> {
    if request.regions.len() > 8 {
        return Err(crate::error::invalid(
            "a structure region batch may contain at most 8 regions",
        ));
    }
    let lease = structure_session(state, &request.session_id)?;
    let mut session = lease.lock().map_err(crate::error::internal)?;
    session
        .scene_region_patch(request.generation, &request.regions)
        .map(|patch| {
            let bytes = salp_bedrock_formats::encode_structure_scene_patch(&patch)
                .map_err(crate::error::internal)?;
            Ok(bytes.into())
        })
        .transpose()
}

pub(crate) fn apply_mcstructure_session_edits(
    state: &WorldStores,

    request: salp_protocol::StructureSessionEditsRequest,
) -> Result<Blob, HostError> {
    let salp_protocol::StructureSessionEditsRequest { session_id, edits } = request;
    let (edits, connectors) = split_edits(&edits)?;
    let lease = structure_session(state, &session_id)?;
    let mut session = lease.lock().map_err(crate::error::internal)?;
    let patch = session
        .apply_batch_patch(&edits, &connectors)
        .map_err(crate::error::structure)?;
    let bytes = salp_bedrock_formats::encode_structure_scene_patch(&patch)
        .map_err(crate::error::internal)?;
    Ok(bytes.into())
}

pub(crate) fn read_mcstructure_session_blocks(
    state: &WorldStores,
    request: salp_protocol::StructureSessionReadRequest,
) -> Result<salp_bedrock_formats::StructureBlockRead, HostError> {
    let lease = structure_session(state, &request.session_id)?;
    let session = lease.lock().map_err(crate::error::internal)?;
    session
        .read_blocks(request.min, request.max, request.layer)
        .map_err(crate::error::structure)
}

pub(crate) fn undo_mcstructure_session(
    state: &WorldStores,

    request: salp_protocol::SessionIdRequest,
) -> Result<Option<Blob>, HostError> {
    let salp_protocol::SessionIdRequest { session_id } = request;
    let lease = structure_session(state, &session_id)?;
    let mut session = lease.lock().map_err(crate::error::internal)?;
    session
        .undo_patch()
        .map(|patch| {
            let bytes = salp_bedrock_formats::encode_structure_scene_patch(&patch)
                .map_err(crate::error::internal)?;
            Ok(bytes.into())
        })
        .transpose()
}

pub(crate) fn redo_mcstructure_session(
    state: &WorldStores,

    request: salp_protocol::SessionIdRequest,
) -> Result<Option<Blob>, HostError> {
    let salp_protocol::SessionIdRequest { session_id } = request;
    let lease = structure_session(state, &session_id)?;
    let mut session = lease.lock().map_err(crate::error::internal)?;
    session
        .redo_patch()
        .map_err(crate::error::structure)?
        .map(|patch| {
            let bytes = salp_bedrock_formats::encode_structure_scene_patch(&patch)
                .map_err(crate::error::internal)?;
            Ok(bytes.into())
        })
        .transpose()
}

pub(crate) fn resize_mcstructure_session(
    state: &WorldStores,

    request: salp_protocol::StructureSessionResizeRequest,
) -> Result<Blob, HostError> {
    let salp_protocol::StructureSessionResizeRequest { session_id, size } = request;
    let lease = structure_session(state, &session_id)?;
    let mut session = lease.lock().map_err(crate::error::internal)?;
    let snapshot = session
        .resize_snapshot(salp_bedrock_formats::McStructureSize {
            x: size[0],
            y: size[1],
            z: size[2],
        })
        .map_err(crate::error::structure)?;
    let bytes = salp_bedrock_formats::encode_structure_scene_snapshot(&snapshot)
        .map_err(crate::error::internal)?;
    Ok(bytes.into())
}

pub(crate) fn save_mcstructure_session(
    state: &WorldStores,

    request: salp_protocol::SessionIdRequest,
) -> Result<Vec<u8>, HostError> {
    let salp_protocol::SessionIdRequest { session_id } = request;
    let lease = structure_session(state, &session_id)?;
    let session = lease.lock().map_err(crate::error::internal)?;
    session.write().map_err(crate::error::structure)
}

pub(crate) async fn close_mcstructure_session(
    state: &WorldStores,
    request: salp_protocol::SessionIdRequest,
) -> Result<(), HostError> {
    if let Some(close) = state
        .structure_sessions
        .sessions
        .begin_close(&request.session_id)?
    {
        if close.is_leader() {
            close.finish(Ok(())).await?;
        } else {
            close.wait().await?;
        }
    }
    Ok(())
}

fn structure_session(
    state: &WorldStores,
    id: &str,
) -> Result<Lease<String, Mutex<salp_bedrock_formats::McStructureSession>>, HostError> {
    state
        .structure_sessions
        .sessions
        .lease(id)?
        .ok_or_else(|| closed_session("mcstructure", id))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn close_waits_for_accepted_work_and_other_structures_remain_accessible() {
        use futures_util::FutureExt;
        let state = WorldStores::default();
        let bytes = create_mcstructure(salp_protocol::StructureCreateRequest {
            size: [1, 1, 1],
            initial_block: None,
        })
        .unwrap();
        let first = open_mcstructure_session(&state, &bytes).unwrap();
        let second = open_mcstructure_session(&state, &bytes).unwrap();
        let mut close = Box::pin(close_mcstructure_session(
            &state,
            salp_protocol::SessionIdRequest {
                session_id: first.session_id.clone(),
            },
        ));
        {
            let operation = structure_session(&state, &first.session_id).unwrap();
            let _held = operation.lock().unwrap();
            assert!(close.as_mut().now_or_never().is_none());
            assert!(save_mcstructure_session(
                &state,
                salp_protocol::SessionIdRequest {
                    session_id: first.session_id.clone()
                }
            )
            .is_err());
            assert!(!save_mcstructure_session(
                &state,
                salp_protocol::SessionIdRequest {
                    session_id: second.session_id
                }
            )
            .unwrap()
            .is_empty());
        }
        close.await.unwrap();
        assert!(structure_session(&state, &first.session_id).is_err());
    }

    #[test]
    fn progressive_region_requests_are_bounded_and_generation_checked() {
        let state = WorldStores::default();
        let bytes = create_mcstructure(salp_protocol::StructureCreateRequest {
            size: [1, 1, 1],
            initial_block: None,
        })
        .unwrap();
        let opened = open_mcstructure_session(&state, &bytes).unwrap();
        let request = salp_protocol::StructureSessionRegionsRequest {
            session_id: opened.session_id,
            generation: 0,
            regions: vec![salp_protocol::StructureRegionKey { x: 0, y: 0, z: 0 }],
        };
        assert!(load_mcstructure_session_regions(&state, request.clone())
            .unwrap()
            .is_some());
        let mut stale = request.clone();
        stale.generation = 1;
        assert!(load_mcstructure_session_regions(&state, stale)
            .unwrap()
            .is_none());
        let mut oversized = request;
        oversized.regions = vec![salp_protocol::StructureRegionKey { x: 0, y: 0, z: 0 }; 9];
        assert!(load_mcstructure_session_regions(&state, oversized).is_err());
    }
}
