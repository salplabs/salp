import { registerBrowserProjectRoot, type WasmServiceModule } from './browserWasmService'
import { fromWorkerRoot, type WorkerRoot } from './workerRoots'

type Entry = { users: number }
const registries = new WeakMap<WasmServiceModule, Map<string, Entry>>()

/**
 * Register `root` under the page-assigned `rootPath` for one operation.
 * Concurrent operations share the registration; the last lease releases it.
 */
export async function acquireBrowserProjectRoot(
  mod: WasmServiceModule,
  root: WorkerRoot,
  rootPath: string
) {
  if (!mod.unregisterProjectRoot) throw new Error('WASM artifact is missing unregisterProjectRoot')
  let entries = registries.get(mod)
  if (!entries) {
    entries = new Map()
    registries.set(mod, entries)
  }
  const active = entries
  let entry = active.get(rootPath)
  if (!entry) {
    const handle = await fromWorkerRoot(root)
    // A concurrent operation may have registered the root while it reopened.
    entry = active.get(rootPath)
    if (!entry) {
      registerBrowserProjectRoot(mod, rootPath, handle)
      entry = { users: 0 }
      active.set(rootPath, entry)
    }
  }
  entry.users++
  const leased = entry
  let released = false
  return {
    rootPath,
    release() {
      if (released) return
      released = true
      if (--leased.users === 0 && active.get(rootPath) === leased) {
        mod.unregisterProjectRoot!(rootPath)
        active.delete(rootPath)
      }
    }
  }
}
