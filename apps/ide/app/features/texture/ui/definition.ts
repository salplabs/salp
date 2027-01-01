import { createTextureTab } from '~/features/texture/textureContracts'
import { isRecoveryPath } from '~/workbench/editor/editorTabRecovery'
import { mediaKindForPath } from '~/workbench/editor/mediaKinds'
import { defineEditor } from '~/workbench/editor/defineEditor'
import { textureFileOpeners } from '~/features/texture/textureFileOpener'

const isImage = (path: string) => mediaKindForPath(path) === 'image'

export const textureEditor = defineEditor({
  kind: 'image',
  tab: {
    icon: 'i-lucide-image',
    editable: true,
    paths: ['textureSetPath'],
    restore: (input, { textureSetPath }) =>
      isImage(input.path)
        ? createTextureTab({
            ...input,
            textureSetPath: isRecoveryPath(textureSetPath) ? textureSetPath : null
          })
        : null,
    openDraft: draft =>
      draft.kind === 'binary' && isImage(draft.path)
        ? createTextureTab({ path: draft.path, preview: false })
        : null
  },
  openers: textureFileOpeners,
  keybindings: 'Texture Studio',
  load: async () => (await import('./parts')).textureParts
})
