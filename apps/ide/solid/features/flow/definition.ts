import { defineEditor } from '~/workbench/editor/defineEditor'
import { flowFileOpeners } from '~/features/flow/flowFileOpeners'

export const flowEditor = defineEditor({
  kind: 'flow',
  openers: flowFileOpeners,
  keybindings: 'Flow',
  load: async () => (await import('./parts')).flowParts
})
