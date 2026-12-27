import type { FileOpenerDefinition } from '~/shared/fileOpeners'
import { mediaKindForPath } from './mediaKinds'

export const workbenchFileOpeners: readonly FileOpenerDefinition[] = [
  {
    id: 'text',
    editorKinds: ['file'],
    actionId: 'explorer.textEditor',
    label: 'Text Editor',
    icon: 'i-lucide-file-text',
    supports: ({ path }) => !mediaKindForPath(path),
    open: ({ path, preview, beside }, host) =>
      host.openText(path, { preview: preview ?? false, beside })
  }
]
