import { createJsonFormTab } from '~/features/json-form/jsonFormContracts'
import { defineEditor } from '~/workbench/editor/defineEditor'
import { jsonFormFileOpeners } from '~/features/json-form/jsonFormFileOpeners'

export const jsonFormEditor = defineEditor({
  kind: 'json-form',
  tab: {
    icon: 'i-lucide-sliders-horizontal',
    titlePrefix: 'Visual',
    editable: true,
    restore: createJsonFormTab
  },
  openers: jsonFormFileOpeners,
  keybindings: 'Visual Editor',
  load: async () => (await import('./parts')).jsonFormParts
})
