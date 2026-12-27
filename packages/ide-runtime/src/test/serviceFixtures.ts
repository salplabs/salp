import { decodeFrame, encodeFrame, type Request, type Response } from '@salpland/protocol'
import { decodeResponseFrame, ownedBuffer, serviceFrameCall } from '../serviceFrames'
export function protocolInfoEnvelope(info: {
  protocolVersion: number
  capabilities: readonly string[]
}) {
  return { domain: 'project', response: { type: 'protocolInfo', ...info } }
}

type Invoke = (command: string, ...rest: unknown[]) => unknown

/**
 * Tauri `invoke` stand-in for frame transports: `salp_dispatch` frames reach
 * `logical` as `{ request }` and its plain response is framed back, so tests
 * keep asserting on decoded requests. Other commands pass through.
 */
export function framedInvoke(logical: Invoke): Invoke {
  return async (command, ...rest) => {
    if (command !== 'salp_dispatch') return logical(command, ...rest)
    const [frame, ...options] = rest
    const request = decodeFrame<Request>(frame as Uint8Array)
    const response = await logical(command, { request }, ...options)
    return ownedBuffer(encodeFrame(response))
  }
}

/** WASM `dispatch` stand-in: `handler` sees decoded requests and returns plain responses. */
export function framedDispatch(handler: (request: Request) => unknown | Promise<unknown>) {
  return async (frame: Uint8Array): Promise<Uint8Array> =>
    encodeFrame(await handler(decodeFrame<Request>(frame)))
}

/** A worker frame call for `request`, as the page posts it. */
export function frameCall(request: Request) {
  return serviceFrameCall(request)
}

/** Decode a worker reply frame. */
export function replyResponse(frame: unknown): Response {
  return decodeResponseFrame(frame as ArrayBuffer)
}
