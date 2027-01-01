import type { FileOpenerDefinition } from '~/shared/fileOpeners'
import { mediaKindForPath } from './mediaKinds'

export const textFileOpener: FileOpenerDefinition = {
  id: 'text',
  actionId: 'explorer.textEditor',
  label: 'Text Editor',
  icon: 'i-lucide-file-text',
  supports: ({ path }) => !mediaKindForPath(path),
  open: ({ path, preview, beside }, host) =>
    host.openText(path, { preview: preview ?? false, beside })
}
