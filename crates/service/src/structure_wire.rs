//! Structure previews in the protocol's JSON block representation, shared by
//! the world domain (structure files) and the language domain (jigsaw
//! previews assembled from a session's index).

use salp_protocol::{BlockDefinition, HostError, StructurePreviewWire};

use crate::error;

pub(crate) fn structure_preview_wire(
    preview: salp_bedrock_formats::StructurePreviewWire,
) -> Result<StructurePreviewWire<BlockDefinition>, HostError> {
    serde_json::from_value(serde_json::to_value(preview).map_err(error::json)?).map_err(error::json)
}

#[cfg(feature = "language")]
pub(crate) fn jigsaw_preview_wire(
    result: salp_bedrock::jigsaw_assembly::JigsawPreviewResult,
    related_paths: Vec<String>,
) -> Result<salp_protocol::JigsawPreviewResult<StructurePreviewWire<BlockDefinition>>, HostError> {
    let wire: salp_protocol::JigsawPreviewResult<_> = result.into();
    Ok(salp_protocol::JigsawPreviewResult {
        preview: structure_preview_wire(wire.preview)?,
        diagnostics: wire.diagnostics,
        piece_count: wire.piece_count,
        seed: wire.seed,
        structure_path: wire.structure_path,
        structure: wire.structure,
        pieces: wire.pieces,
        connectors: wire.connectors,
        related_paths,
        graph: wire.graph,
        error: wire.error,
    })
}
