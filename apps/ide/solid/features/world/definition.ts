import { defineEditor } from '~/workbench/editor/defineEditor'
import { worldFileOpeners } from '~/features/world/worldFileOpeners'

export const worldEditor = defineEditor({
  kind: 'world',
  openers: worldFileOpeners,
  keybindings: 'World',
  load: async () => (await import('./parts')).worldParts
})
