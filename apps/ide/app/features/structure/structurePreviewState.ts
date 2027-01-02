import type { McStructurePreview, JigsawPreviewDiagnostic } from '@salplabs/ide-runtime/protocol'
import { sameBytes } from '~/shared/sameBytes'
import type { StudioHistoryEntry } from '~/features/voxel-studio/engine/studioSource'
import type { JigsawAssembly } from './structureResource'

export type StructureResourceState = {
  bytes: Uint8Array
  preview: McStructurePreview
  /** Changes while a retained Rust session is dirty; bytes update on save. */
  contentRevision: number
  edit?: StudioHistoryEntry
  /** Pack-index and approximation diagnostics for generated jigsaw previews. */
  diagnostics?: JigsawPreviewDiagnostic[]
  /** Number of assembled pieces, only present for a jigsaw preview. */
  jigsawPieceCount?: number
  jigsaw?: JigsawAssembly
}

function clonePreview(preview: McStructurePreview): McStructurePreview {
  const cloneIndices = (indices: number[] | Int32Array | undefined) =>
    indices instanceof Int32Array ? indices : indices ? [...indices] : undefined
  return {
    sceneGeneration: preview.sceneGeneration,
    // Region payloads are immutable. Shallow-copy the directory for history,
    // while preserving unchanged region identity across local patches.
    regions: preview.regions ? [...preview.regions] : undefined,
    size: { ...preview.size },
    palette: preview.palette.map(block => ({
      name: block.name,
      version: block.version,
      states: { ...block.states }
    })),
    faces: preview.faces?.map(face => ({ ...face })),
    pickBlocks: preview.pickBlocks?.map(block => ({ ...block })),
    secondaryPickBlocks: preview.secondaryPickBlocks?.map(block => ({ ...block })),
    quads: preview.quads?.map(quad => ({ ...quad })),
    secondaryQuads: preview.secondaryQuads?.map(quad => ({ ...quad })),
    blockIndices: cloneIndices(preview.blockIndices),
    primaryBlockIndices: cloneIndices(preview.primaryBlockIndices),
    secondaryBlockIndices: cloneIndices(preview.secondaryBlockIndices),
    entities: preview.entities?.map(entity => ({
      identifier: entity.identifier,
      position: [...entity.position] as [number, number, number],
      rotation: entity.rotation ? ([...entity.rotation] as [number, number]) : undefined
    }))
  }
}

export function cloneState(state: StructureResourceState): StructureResourceState {
  return {
    // The retained session owns edits. A save replaces this buffer in the current state.
    bytes: state.bytes,
    preview: clonePreview(state.preview),
    contentRevision: state.contentRevision,
    edit: state.edit,
    diagnostics: state.diagnostics?.map(diagnostic => ({ ...diagnostic })),
    jigsawPieceCount: state.jigsawPieceCount,
    // Assembly data is replaced wholesale on every reload, never mutated.
    jigsaw: state.jigsaw
  }
}

export function equalState(left: StructureResourceState, right: StructureResourceState): boolean {
  return left.contentRevision === right.contentRevision && sameBytes(left.bytes, right.bytes)
}
