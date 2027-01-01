import type { IdeTextureTab } from './textureContracts'
import type { SessionDefinition } from '~/workbench/editor/editorDefinitions'
import { createTextureSession } from './textureSession'
import { textureActionAdapter } from './textureActionAdapter'
import { textureRecovery } from './textureRecovery'

export const textureSessionDefinition: SessionDefinition<IdeTextureTab> = {
  kind: 'image',
  recovery: textureRecovery,
  createViewState: () => ({
    textureView: { tool: 'pencil' }
  }),
  createSession: createTextureSession,
  actionAdapter: textureActionAdapter
}
