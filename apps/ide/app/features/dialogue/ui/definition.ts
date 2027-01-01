import { createDialogueTab } from '~/features/dialogue/dialogueContracts'
import { defineEditor } from '~/workbench/editor/defineEditor'
import { dialogueFileOpeners } from '~/features/dialogue/dialogueFileOpeners'

export const dialogueEditor = defineEditor({
  kind: 'dialogue',
  tab: {
    icon: 'i-lucide-messages-square',
    titlePrefix: 'Dialogue Studio',
    editable: true,
    restore: createDialogueTab
  },
  openers: dialogueFileOpeners,
  keybindings: 'Dialogue Studio',
  load: async () => (await import('./parts')).dialogueParts
})
