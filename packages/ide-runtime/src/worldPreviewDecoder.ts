import type { WorldChunkOutcome, WorldRegionOutcome } from './worldPreview'
import { decodeWorldChunkOutcomes, decodeWorldRegionOutcomes } from './worldPreviewBinary'
import { createWorkerRpc, type WorkerRpc } from './workerRpc'

let worker: WorkerRpc | null = null
function decoderWorker(): WorkerRpc | null {
  if (typeof Worker === 'undefined') return null
  if (!worker) {
    const active = createWorkerRpc(
      new Worker(new URL('./worldPreviewDecode.worker.ts', import.meta.url), { type: 'module' }),
      'World preview decoder',
      () => {
        if (worker === active) worker = null
      }
    )
    worker = active
  }
  return worker
}

/**
 * Decode native meshes without parsing palettes or tuples on the UI thread.
 * `bytes` is a blob view into its reply frame; the frame buffer moves to the
 * worker, so its other views must not be used afterwards.
 */
export function decodeWorldChunkOutcomesAsync(bytes: Uint8Array): Promise<WorldChunkOutcome[]> {
  const active = decoderWorker()
  if (!active) return Promise.resolve(decodeWorldChunkOutcomes(bytes))
  return active.request({ kind: 'chunks', bytes }, [bytes.buffer as ArrayBuffer])
}

export function decodeWorldRegionOutcomesAsync(bytes: Uint8Array): Promise<WorldRegionOutcome[]> {
  const active = decoderWorker()
  if (!active) return Promise.resolve(decodeWorldRegionOutcomes(bytes))
  return active.request({ kind: 'regions', bytes }, [bytes.buffer as ArrayBuffer])
}
