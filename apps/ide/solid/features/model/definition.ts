import { defineEditor } from '~/workbench/editor/defineEditor'
import { modelFileOpeners } from '~/features/model/modelFileOpeners'

const keybindings = 'Model Studio'

export const modelPreviewEditor = defineEditor({
  kind: 'model-preview',
  keybindings,
  load: async () => (await import('./parts')).modelPreviewParts
})

export const modelEditEditor = defineEditor({
  kind: 'model-edit',
  openers: modelFileOpeners,
  keybindings,
  load: async () => (await import('./parts')).modelEditParts
})
