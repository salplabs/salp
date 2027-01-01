import { defineEditor } from '~/workbench/editor/defineEditor'
import { textureFileOpeners } from '~/features/texture/textureFileOpener'

export const textureEditor = defineEditor({
  kind: 'image',
  openers: textureFileOpeners,
  keybindings: 'Texture Studio',
  load: async () => (await import('./parts')).textureParts
})
