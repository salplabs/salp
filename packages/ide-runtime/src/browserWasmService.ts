import {
  createBrowserServiceClient,
  setBrowserServiceDispatch,
  type BrowserDispatchFn
} from './browserServiceTransport'
import type { ServiceClient } from './serviceClient'

export type WasmServiceModule = {
  dispatch: (bytes: Uint8Array) => Promise<Uint8Array> | Uint8Array
  registerProjectRoot?: (rootPath: string, root: FileSystemDirectoryHandle) => void
  unregisterProjectRoot?: (rootPath: string) => void
  drainServiceEvents?: () => Uint8Array
}

function bindDispatch(mod: WasmServiceModule): BrowserDispatchFn {
  return async requestBytes => {
    const response = await mod.dispatch(requestBytes)
    return response instanceof Uint8Array ? response : new Uint8Array(response)
  }
}

/**
 * Typed client that owns its WASM `dispatch` binding — prefer this at worker
 * load sites over `installBrowserServiceDispatch` + `browserServiceClient()`.
 */
export function createBrowserServiceClientFromModule(mod: WasmServiceModule): ServiceClient {
  return createBrowserServiceClient({ dispatch: bindDispatch(mod) })
}

/**
 * Bind a loaded WASM artifact's `dispatch(bytes)` to the default browser transport.
 * Prefer {@link createBrowserServiceClientFromModule} when the caller can hold the client.
 */
export function installBrowserServiceDispatch(mod: WasmServiceModule): void {
  setBrowserServiceDispatch(bindDispatch(mod))
}

/** Register an FSA directory handle for later path-based service requests. */
export function registerBrowserProjectRoot(
  mod: WasmServiceModule,
  rootPath: string,
  root: FileSystemDirectoryHandle
): void {
  if (typeof mod.registerProjectRoot !== 'function') {
    throw new Error('WASM artifact is missing registerProjectRoot')
  }
  mod.registerProjectRoot(rootPath, root)
}

/**
 * Typed client over the currently installed browser WASM dispatch binding.
 * Prefer {@link createBrowserServiceClientFromModule} at boot/load sites.
 */
export function browserServiceClient(): ServiceClient {
  return createBrowserServiceClient()
}
