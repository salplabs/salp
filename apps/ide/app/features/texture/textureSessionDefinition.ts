import type { IdeTextureTab } from './textureContracts'
import type { SessionDefinition } from '~/workbench/editor/editorDefinitions'
import { createTextureSession } from './textureSession'
import { textureActionAdapter } from './textureActionAdapter'

export const textureSessionDefinition: SessionDefinition<IdeTextureTab> = {
  kind: 'image',
  createViewState: () => ({
    textureView: { tool: 'pencil' }
  }),
  createSession: createTextureSession,
  actionAdapter: textureActionAdapter
}
