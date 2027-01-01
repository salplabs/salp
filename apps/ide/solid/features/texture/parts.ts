import { textureSessionDefinition } from '~/features/texture/textureSessionDefinition'
import { editorParts } from '~/workbench/editor/defineEditor'
import { TextureEditor } from './TextureEditor'
import { texturePane } from './texturePane'

export const textureParts = editorParts({
  session: textureSessionDefinition,
  createPane: texturePane,
  component: TextureEditor
})
