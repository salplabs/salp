import { decodeFrame, encodeFrame, type Request, type Response } from '@salplabs/protocol'

/**
 * A service request crossing a worker boundary: the encoded frame plus the
 * routing fields a worker needs without parsing it. The frame is transferred.
 */
export type ServiceFrameCall = {
  kind: 'frame'
  domain: Request['domain']
  type: string
  /** World preview generation, so workers can drop stale loads unparsed. */
  generation?: number
  /** Decode the reply's preview meshes in the worker and return the outcomes. */
  decode?: 'worldChunks' | 'worldRegions'
  frame: ArrayBuffer
}

export function installsVanilla(domain: string, type: string): boolean {
  return domain === 'vanilla' && (type === 'installArchive' || type === 'download')
}

export function encodeRequestFrame(request: Request): Uint8Array {
  return encodeFrame(request)
}

export function decodeResponseFrame(frame: ArrayBuffer | Uint8Array): Response {
  return decodeFrame<Response>(frame instanceof Uint8Array ? frame : new Uint8Array(frame))
}

/** A frame call for `request`; pass `call.frame` as a transferable. */
export function serviceFrameCall(request: Request): ServiceFrameCall {
  const generation = worldGeneration(request)
  return {
    kind: 'frame',
    domain: request.domain,
    type: request.request.type,
    ...(generation === undefined ? {} : { generation }),
    frame: ownedBuffer(encodeRequestFrame(request))
  }
}

function worldGeneration(request: Request): number | undefined {
  if (request.domain !== 'world') return undefined
  const body = request.request
  if (body.type === 'cancelChunkLoads') return body.generation
  if (body.type === 'loadChunks' || body.type === 'loadRegions') return body.request.generation ?? 0
  return undefined
}

/** The buffer behind `bytes`, copied only when it is shared or offset. */
export function ownedBuffer(bytes: Uint8Array): ArrayBuffer {
  return bytes.buffer instanceof ArrayBuffer &&
    bytes.byteOffset === 0 &&
    bytes.byteLength === bytes.buffer.byteLength
    ? bytes.buffer
    : bytes.slice().buffer
}

const rootPaths = new WeakMap<FileSystemDirectoryHandle, string>()
let nextRoot = 1

/**
 * Stable host path for a directory handle. The page writes it into a request
 * before encoding, and the worker registers the handle under it, so workers
 * never rewrite a request frame.
 */
export function browserRootPath(root: FileSystemDirectoryHandle): string {
  let path = rootPaths.get(root)
  if (!path) {
    path = `browser-root-${nextRoot++}`
    rootPaths.set(root, path)
  }
  return path
}
