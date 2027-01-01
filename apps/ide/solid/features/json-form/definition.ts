import { defineEditor } from '~/workbench/editor/defineEditor'
import { jsonFormFileOpeners } from '~/features/json-form/jsonFormFileOpeners'

export const jsonFormEditor = defineEditor({
  kind: 'json-form',
  openers: jsonFormFileOpeners,
  keybindings: 'Visual Editor',
  load: async () => (await import('./parts')).jsonFormParts
})
