import { isConstrainedConnection } from './buildWasmPrefetch'
import { sharedWorkspaceModule } from './wasmModuleShare'
import { beginWebStartup } from './webProjectHub'

/**
 * Start everything the remembered project needs at `t = 0`, before the workbench
 * UI bundle finishes downloading/mounting: the engine, its worker, and the one
 * check of the project that the restore and the language server share. With Data
 * Saver, the engine waits until that check finds a folder to read.
 */
export function prebootLastWebProject(projectId: string | null): void {
  if (!projectId || typeof Worker === 'undefined' || typeof indexedDB === 'undefined') return
  // Preboot is strictly best-effort; normal project activation remains authoritative.
  const { project } = beginWebStartup(projectId)
  const directory = project.then(checked => checked?.handle ?? null)
  const start = () => {
    void sharedWorkspaceModule().catch(() => undefined)
    void import('./webLsp')
      .then(({ startPrebootWebLanguageServer }) =>
        startPrebootWebLanguageServer(projectId, directory)
      )
      .catch(() => undefined)
  }
  const waits = isConstrainedConnection()
  if (!waits) start()
  void directory
    .then(handle => {
      if (waits && handle) start()
    })
    .catch(() => undefined)
}
