import { createFlowTab } from '../flowContracts'
import { defineEditor } from '~/workbench/editor/defineEditor'
import { flowFileOpeners } from '../flowFileOpeners'

export const flowEditor = defineEditor({
  paneLifetime: 'close',
  kind: 'flow',
  tab: {
    icon: 'i-lucide-git-branch',
    titlePrefix: 'Flow',
    editable: true,
    restore: createFlowTab
  },
  openers: flowFileOpeners,
  keybindings: 'Flow',
  load: async () => (await import('./parts')).flowParts
})
