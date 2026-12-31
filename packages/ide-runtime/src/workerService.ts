import { SERVICE_ROUTES, type Request, type Response } from '@salplabs/protocol'
import { acquireBrowserProjectRoot } from './browserProjectRoots'
import type { WasmServiceModule } from './browserWasmService'
import { decodeWorldChunkOutcomes, decodeWorldRegionOutcomes } from './worldPreviewBinary'
import { HostFailure, hostErrorFromUnknown } from './protocol'
import { decodeResponseFrame, ownedBuffer } from './serviceFrames'
import type { ServiceWorkerRequest } from './workerServiceTransport'

export type WorkerCall = ServiceWorkerRequest & { id: number }

/**
 * Worker side of the frame transport: frames go to WASM `dispatch` and back
 * unparsed. Routing reads only the `domain`/`type` fields beside the frame.
 * World preview loads instead decode their meshes here, in the same call, so
 * the page receives ready outcomes without a second queued round trip.
 */
export function createWasmWorkerHandler(
  load: (route?: Pick<Request, 'domain'> & { type?: string }) => Promise<WasmServiceModule>
) {
  return async (call: ServiceWorkerRequest): Promise<ArrayBuffer | unknown> => {
    if (call.kind !== 'frame') {
      throw new HostFailure({
        code: 'invalid-input',
        message: 'Unknown worker transport operation',
        paths: [],
        causes: []
      })
    }
    const routes: Record<string, Record<string, readonly string[]>> = SERVICE_ROUTES
    if (!Array.isArray(routes[call.domain]?.[call.type])) {
      throw new HostFailure({
        code: 'invalid-input',
        message: 'Invalid worker service request',
        paths: [],
        causes: []
      })
    }
    const mod = await load({ domain: call.domain, type: call.type })
    const lease =
      call.root && call.rootPath
        ? await acquireBrowserProjectRoot(mod, call.root, call.rootPath)
        : undefined
    try {
      const reply = await mod.dispatch(new Uint8Array(call.frame))
      if (!call.decode) return ownedBuffer(reply)
      return decodePreviewMeshes(decodeResponseFrame(reply), call.decode)
    } finally {
      lease?.release()
    }
  }
}

function decodePreviewMeshes(response: Response, decode: 'worldChunks' | 'worldRegions') {
  if (response.domain !== 'world' || response.response.type !== 'previewMeshes') {
    throw new HostFailure({
      code: 'internal',
      message: 'World load answered without preview meshes',
      paths: [],
      causes: []
    })
  }
  const meshes = response.response.meshes
  return decode === 'worldChunks'
    ? decodeWorldChunkOutcomes(meshes)
    : decodeWorldRegionOutcomes(meshes)
}

function transferables(value: unknown, buffers = new Set<ArrayBuffer>()): ArrayBuffer[] {
  if (value instanceof ArrayBuffer) buffers.add(value)
  else if (ArrayBuffer.isView(value) && value.buffer instanceof ArrayBuffer)
    buffers.add(value.buffer)
  else if (value && typeof value === 'object') {
    for (const child of Object.values(value)) transferables(child, buffers)
  }
  return [...buffers]
}

export async function replyToWorker(
  call: WorkerCall,
  operation: () => Promise<unknown>
): Promise<void> {
  try {
    const result = await operation()
    // Frames and taken payloads move to the page instead of being copied.
    self.postMessage({ id: call.id, ok: true, result }, { transfer: transferables(result) })
  } catch (error) {
    self.postMessage({
      id: call.id,
      ok: false,
      error: hostErrorFromUnknown(
        error,
        error instanceof DOMException && error.name === 'AbortError' ? 'cancelled' : 'internal'
      )
    })
  }
}
