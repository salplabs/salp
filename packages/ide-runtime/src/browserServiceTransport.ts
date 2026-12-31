import type { ServiceTransport } from './serviceClient'
import type { Request, Response } from '@salplabs/protocol'
import { createServiceClient, type ServiceClient } from './serviceClient'
import { decodeResponseFrame, encodeRequestFrame } from './serviceFrames'

export type BrowserDispatchFn = (requestBytes: Uint8Array) => Promise<Uint8Array>

export type BrowserServiceTransportOptions = {
  /**
   * Low-level WASM `dispatch(bytes) -> bytes` binder. When omitted, callers must
   * install one with `setBrowserServiceDispatch` before invoking requests
   * (workers install this after loading the service-capable artifact).
   */
  dispatch?: BrowserDispatchFn
}

// Fallback for callers that have not yet migrated to passing `{ dispatch }`
// into createBrowserServiceTransport / createBrowserServiceClient. Workers
// should prefer createBrowserServiceClientFromModule at load time.
let installedDispatch: BrowserDispatchFn | undefined

/** Install the WASM dispatch binding used by the default browser transport. */
export function setBrowserServiceDispatch(dispatch: BrowserDispatchFn | undefined): void {
  installedDispatch = dispatch
}

/** Browser/WASM transport for the generated Phase 1 service client. */
export function createBrowserServiceTransport(
  options: BrowserServiceTransportOptions = {}
): ServiceTransport {
  return {
    async invoke(req) {
      const dispatch = options.dispatch ?? installedDispatch
      if (!dispatch) {
        throw new Error(
          'Browser service transport has no WASM dispatch binding. ' +
            'Call setBrowserServiceDispatch(...) after loading the service artifact, ' +
            'or pass { dispatch } to createBrowserServiceTransport.'
        )
      }
      return decodeResponseFrame(await dispatch(encodeRequestFrame(req)))
    }
  }
}

export function createBrowserServiceClient(
  options: BrowserServiceTransportOptions = {}
): ServiceClient {
  return createServiceClient(createBrowserServiceTransport(options))
}

/** In-memory transport for contract tests against a scripted handler. */
export function createMemoryServiceTransport(
  handler: (request: Request) => Promise<Response> | Response
): ServiceTransport {
  return {
    invoke: async req => handler(req)
  }
}
