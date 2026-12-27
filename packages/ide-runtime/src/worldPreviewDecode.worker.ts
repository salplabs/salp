/// <reference lib="webworker" />
import { decodeWorldChunkOutcomes, decodeWorldRegionOutcomes } from './worldPreviewBinary'
import { hostErrorFromUnknown } from './protocol'

self.onmessage = (
  event: MessageEvent<{ id: number; kind?: 'chunks' | 'regions'; bytes: Uint8Array }>
) => {
  try {
    const outcomes =
      event.data.kind === 'regions'
        ? decodeWorldRegionOutcomes(event.data.bytes)
        : decodeWorldChunkOutcomes(event.data.bytes)
    const transfers = new Set<Transferable>()
    if (event.data.kind === 'regions') transfers.add(event.data.bytes.buffer)
    for (const outcome of outcomes) {
      if ('preview' in outcome && outcome.preview) {
        transfers.add(outcome.preview.packedQuads.buffer)
        transfers.add(outcome.preview.packedPickBlocks.buffer)
      } else if ('mesh' in outcome && outcome.mesh) {
        // Quad records are allocated by the decoder, not views of the reply.
        transfers.add(outcome.mesh.quads.buffer)
        for (const column of outcome.mesh.pickColumns) transfers.add(column.packedPicks.buffer)
      }
    }
    self.postMessage({ id: event.data.id, ok: true, result: outcomes }, [...transfers])
  } catch (cause) {
    self.postMessage({
      id: event.data.id,
      ok: false,
      error: hostErrorFromUnknown(cause)
    })
  }
}
