import { loadCatalogMeta, queryHandlePermission } from './catalogStore'
import { resolveWebProjectDirectoryHandle } from './webProjectHub'

/**
 * Kick off the web LSP worker at `t = 0` (before the workbench UI bundle
 * finishes downloading/mounting) when a remembered project has a granted
 * directory handle in IndexedDB.
 */
export function prebootLastWebProject(projectId: string | null): void {
  if (!projectId || typeof Worker === 'undefined' || typeof indexedDB === 'undefined') return
  void (async () => {
    try {
      const meta = await loadCatalogMeta()
      const entry = meta.projects.find(project => project.id === projectId)
      if (!entry) return
      const handle = await resolveWebProjectDirectoryHandle(entry)
      if (!handle) return
      if ((await queryHandlePermission(handle)) !== 'granted') return
      const { startPrebootWebLanguageServer } = await import('./webLsp')
      startPrebootWebLanguageServer(projectId, handle)
    } catch {
      // Preboot is strictly best-effort; normal project activation remains authoritative.
    }
  })()
}
