/**
 * Compile geometry off the main thread: large geometries go to a shared
 * worker and come back as transferred tables, so opening a big model does not
 * stall the page. Small ones, and hosts without workers, compile inline.
 */
import { packBoxes } from './boxTransfer'
import { compileBedrockGeometry } from './geometryCompiler'
import type { CompiledBedrockGeometry } from './types'
export { compiledTransfers } from './compiledTransfers'
import type { IGeoSchema } from '../schema/model'

/** Below this many cubes the worker round trip costs more than compiling inline. */
const WORKER_CUBE_THRESHOLD = 2000

function cubeCount(geometry: IGeoSchema): number {
  let count = 0
  for (const bone of geometry.bones ?? []) count += bone.cubes?.length ?? 0
  return count
}

type Pending = {
  resolve: (compiled: CompiledBedrockGeometry) => void
  reject: (error: Error) => void
}
let worker: Worker | null = null
let failed = false
let nextId = 0
const pending = new Map<number, Pending>()

function compileWorker(): Worker | null {
  if (failed || typeof Worker === 'undefined') return null
  if (worker) return worker
  try {
    worker = new Worker(new URL('./compile.worker.ts', import.meta.url), { type: 'module' })
  } catch {
    failed = true
    return null
  }
  worker.onmessage = (
    event: MessageEvent<
      | { id: number; ok: true; compiled: CompiledBedrockGeometry }
      | { id: number; ok: false; error: string }
    >
  ) => {
    const request = pending.get(event.data.id)
    pending.delete(event.data.id)
    if (!request) return
    if (event.data.ok) request.resolve(event.data.compiled)
    else request.reject(new Error(event.data.error))
  }
  worker.onerror = () => {
    // A worker that cannot start (a host without module workers) is not retried.
    failed = true
    worker?.terminate()
    worker = null
    for (const request of pending.values()) request.reject(new Error('Geometry worker failed.'))
    pending.clear()
  }
  return worker
}

/**
 * Compile `geometry`, in the shared worker when it is large. Falls back to
 * compiling inline whenever the worker is unavailable or fails.
 */
export async function compileBedrockGeometryAsync(
  geometry: IGeoSchema,
  threshold = WORKER_CUBE_THRESHOLD
): Promise<CompiledBedrockGeometry> {
  const count = cubeCount(geometry)
  const active = count >= threshold ? compileWorker() : null
  if (!active) return compileBedrockGeometry(geometry)
  const id = ++nextId
  try {
    return await new Promise<CompiledBedrockGeometry>((resolve, reject) => {
      // A synchronous structured-clone error has no reply to release the request.
      const packed = count >= WORKER_CUBE_THRESHOLD ? packBoxes(geometry, count) : undefined
      if (packed)
        active.postMessage({ id, ...packed }, [
          packed.boxes.counts.buffer,
          packed.boxes.values.buffer
        ])
      else active.postMessage({ id, geometry })
      pending.set(id, { resolve, reject })
    })
  } catch {
    return compileBedrockGeometry(geometry)
  }
}
