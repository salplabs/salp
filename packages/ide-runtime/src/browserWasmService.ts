import { createServiceClient, type ServiceClient } from './serviceClient'
import { decodeResponseFrame, encodeRequestFrame } from './serviceFrames'

export type WasmServiceModule = {
  dispatch: (bytes: Uint8Array) => Promise<Uint8Array> | Uint8Array
  registerProjectRoot?: (rootPath: string, root: FileSystemDirectoryHandle) => void
  unregisterProjectRoot?: (rootPath: string) => void
}

export function createBrowserServiceClientFromModule(mod: WasmServiceModule): ServiceClient {
  return createServiceClient({
    invoke: async request => decodeResponseFrame(await mod.dispatch(encodeRequestFrame(request)))
  })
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
