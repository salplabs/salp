/// <reference lib="webworker" />
import type { BoxTransfer } from './boxTransfer'
import { compileTables } from './geometryCompiler'
import { compiledTransfers } from './compiledTransfers'
import type { IGeoSchema } from '../schema/model'

self.onmessage = (
  event: MessageEvent<{ id: number; geometry: IGeoSchema; boxes?: BoxTransfer }>
) => {
  try {
    const compiled = compileTables(event.data.geometry, {}, event.data.boxes)
    self.postMessage({ id: event.data.id, ok: true, compiled }, compiledTransfers(compiled))
  } catch (cause) {
    self.postMessage({
      id: event.data.id,
      ok: false,
      error: cause instanceof Error ? cause.message : String(cause)
    })
  }
}
