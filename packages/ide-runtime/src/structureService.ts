import type { CompactStructurePreview } from './contracts'
import type { BlockDefinition, StructurePreviewWire, WorldRequest } from '@salplabs/protocol'
import type { McStructureSession } from './mcstructure'
import { createProgressiveStructureSession } from './progressiveStructureSession'
import { decodeStructureScenePatch, decodeStructureSceneSnapshot } from './structureSceneBinary'
import type { ServiceClient } from './serviceClient'

export function normalizeStructurePreview(
  preview: StructurePreviewWire<BlockDefinition>
): CompactStructurePreview {
  return {
    ...preview,
    palette: preview.palette.map(block => ({
      ...block,
      states: block.states ?? {},
      version: block.version ?? 0
    }))
  }
}

/** Both hosts share session policy; each operation is one call whose scene travels inline. */
export async function openServiceStructureSession(
  client: Pick<ServiceClient, 'request'> & { isClosed?: () => boolean },
  bytes: Uint8Array
): Promise<McStructureSession> {
  const world = <T extends WorldRequest>(request: T) => client.request({ domain: 'world', request })
  const opened = await world({ type: 'openStructureSession', contents: bytes })
  const sessionId = opened.sessionId
  const close = async () => {
    if (!client.isClosed?.()) await world({ type: 'closeStructureSession', sessionId })
  }
  let snapshot: ReturnType<typeof decodeStructureSceneSnapshot>
  try {
    snapshot = decodeStructureSceneSnapshot(opened.scene)
  } catch (error) {
    try {
      await close()
    } catch (cleanup) {
      throw new AggregateError(
        [error, cleanup],
        'Structure session initialization and cleanup failed'
      )
    }
    throw error
  }
  const patch = (result: { type: 'empty' } | { type: 'structureScene'; scene: Uint8Array }) =>
    result.type === 'structureScene' ? decodeStructureScenePatch(result.scene) : null
  return createProgressiveStructureSession(snapshot, {
    loadRegions: async (generation, regions) =>
      patch(await world({ type: 'loadStructureSessionRegions', sessionId, generation, regions })),
    readBlocks: (min, max, layer = 'primary') =>
      world({ type: 'readStructureSessionBlocks', sessionId, min, max, layer }),
    applyEdits: async edits =>
      decodeStructureScenePatch(
        (await world({ type: 'applyStructureSessionEdits', sessionId, edits })).scene
      ),
    undo: async () => patch(await world({ type: 'undoStructureSession', sessionId })),
    redo: async () => patch(await world({ type: 'redoStructureSession', sessionId })),
    resize: async size =>
      decodeStructureSceneSnapshot(
        (await world({ type: 'resizeStructureSession', sessionId, size: [size.x, size.y, size.z] }))
          .scene
      ),
    write: async () => (await world({ type: 'saveStructureSession', sessionId })).contents,
    close
  })
}
