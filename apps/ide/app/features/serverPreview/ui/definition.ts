import {
  createServerBlockPreviewTab,
  createServerEntityPreviewTab
} from '../serverPreviewContracts'
import { defineEditor } from '~/workbench/editor/defineEditor'
import { serverBlockFileOpener, serverEntityFileOpener } from '../serverPreviewFileOpeners'
import { serverPreviewSettingsActions } from '../serverPreviewActions'

const tab = { icon: 'i-lucide-box', reloadable: true }

export const serverEntityEditor = defineEditor({
  paneLifetime: 'close',
  kind: 'server-entity-preview',
  tab: { ...tab, restore: createServerEntityPreviewTab },
  openers: [serverEntityFileOpener],
  commands: () => serverPreviewSettingsActions('server-entity-preview'),
  load: async () => (await import('./parts')).serverEntityParts
})

export const serverBlockEditor = defineEditor({
  paneLifetime: 'close',
  kind: 'server-block-preview',
  tab: { ...tab, restore: createServerBlockPreviewTab },
  openers: [serverBlockFileOpener],
  commands: () => serverPreviewSettingsActions('server-block-preview'),
  load: async () => (await import('./parts')).serverBlockParts
})
