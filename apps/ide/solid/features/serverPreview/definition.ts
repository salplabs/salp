import { defineEditor } from '~/workbench/editor/defineEditor'
import {
  serverBlockFileOpener,
  serverEntityFileOpener
} from '~/features/serverPreview/serverPreviewFileOpeners'
import { serverPreviewSettingsActions } from '~/features/serverPreview/serverPreviewActions'

export const serverEntityEditor = defineEditor({
  kind: 'server-entity-preview',
  openers: [serverEntityFileOpener],
  commands: () => serverPreviewSettingsActions('server-entity-preview'),
  load: async () => (await import('./parts')).serverEntityParts
})

export const serverBlockEditor = defineEditor({
  kind: 'server-block-preview',
  openers: [serverBlockFileOpener],
  commands: () => serverPreviewSettingsActions('server-block-preview'),
  load: async () => (await import('./parts')).serverBlockParts
})
