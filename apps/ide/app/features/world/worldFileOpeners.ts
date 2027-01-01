import type { FileOpenerDefinition, FileOpenerHost } from '~/shared/fileOpeners'
import { projectRelativeDocumentPath } from '~/workbench/editor/documentIdentity'
import { createWorldTab } from './worldContracts'

/** Open a configured world using a project-confined retained session. */
export function openWorldPreview(host: FileOpenerHost, path: string): void {
  const opened = host.project()
  if (!opened) {
    host.warn('World preview unavailable', 'Open a project before previewing a world.')
    return
  }
  host.showEditor()
  const tab = createWorldTab({ path: projectRelativeDocumentPath(path, opened.locationKey) })
  host.documents.openEditorTab(tab)
}

/** Configured world directories enter through the Worlds sidebar, not a file suffix. */
export const worldFileOpeners: readonly FileOpenerDefinition[] = [
  {
    id: 'world-preview',
    actionId: 'explorer.worldPreview',
    label: 'World',
    icon: 'i-lucide-globe',
    supports: target => target.fileType === 'world',
    open: (request, host) => {
      if (request.isCurrent?.() === false) return
      openWorldPreview(host, request.path)
    }
  }
]
