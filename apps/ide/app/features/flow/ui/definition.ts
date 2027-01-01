import { createFlowTab } from '~/features/flow/flowContracts'
import { defineEditor } from '~/workbench/editor/defineEditor'
import { flowFileOpeners } from '~/features/flow/flowFileOpeners'

export const flowEditor = defineEditor({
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
