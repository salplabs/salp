import { defineEditor } from '~/workbench/editor/defineEditor'
import { structureFileOpeners } from '~/features/structure/structureFileOpeners'

export const structureEditor = defineEditor({
  kind: 'structure',
  openers: structureFileOpeners,
  keybindings: 'Structure',
  load: async () => (await import('./parts')).structureParts
})
