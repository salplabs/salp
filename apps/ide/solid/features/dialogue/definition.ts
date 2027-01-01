import { defineEditor } from '~/workbench/editor/defineEditor'
import { dialogueFileOpeners } from '~/features/dialogue/dialogueFileOpeners'

export const dialogueEditor = defineEditor({
  kind: 'dialogue',
  openers: dialogueFileOpeners,
  keybindings: 'Dialogue Studio',
  load: async () => (await import('./parts')).dialogueParts
})
