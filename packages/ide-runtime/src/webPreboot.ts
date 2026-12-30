import { sharedWorkspaceModule } from './wasmModuleShare'
import { beginWebStartup } from './webProjectHub'

/**
 * Start everything the remembered project needs at `t = 0`, before the workbench
 * UI bundle finishes downloading/mounting: the engine, its worker, and the one
 * check of the project that the restore and the language server share.
 */
export function prebootLastWebProject(projectId: string | null): void {
  if (!projectId || typeof Worker === 'undefined' || typeof indexedDB === 'undefined') return
  // Preboot is strictly best-effort; normal project activation remains authoritative.
  void sharedWorkspaceModule().catch(() => undefined)
  const { project } = beginWebStartup(projectId)
  const directory = project.then(checked => checked?.handle ?? null)
  void directory.catch(() => undefined)
  void import('./webLsp')
    .then(({ startPrebootWebLanguageServer }) =>
      startPrebootWebLanguageServer(projectId, directory)
    )
    .catch(() => undefined)
}
