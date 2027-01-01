import {
  createServerBlockPreviewTab,
  createServerEntityPreviewTab
} from '~/features/serverPreview/serverPreviewContracts'
import { defineEditor } from '~/workbench/editor/defineEditor'
import {
  serverBlockFileOpener,
  serverEntityFileOpener
} from '~/features/serverPreview/serverPreviewFileOpeners'
import { serverPreviewSettingsActions } from '~/features/serverPreview/serverPreviewActions'

const tab = { icon: 'i-lucide-box', reloadable: true }

export const serverEntityEditor = defineEditor({
  kind: 'server-entity-preview',
  tab: { ...tab, restore: createServerEntityPreviewTab },
  openers: [serverEntityFileOpener],
  commands: () => serverPreviewSettingsActions('server-entity-preview'),
  load: async () => (await import('./parts')).serverEntityParts
})

export const serverBlockEditor = defineEditor({
  kind: 'server-block-preview',
  tab: { ...tab, restore: createServerBlockPreviewTab },
  openers: [serverBlockFileOpener],
  commands: () => serverPreviewSettingsActions('server-block-preview'),
  load: async () => (await import('./parts')).serverBlockParts
})
