import type {
  EditorSessionFactoryContext,
  EditorSessionSetup
} from '~/workbench/editor/editorDefinitions'
import type { TextureEditorContext } from './textureContracts'
import { createSessionTools } from '~/workbench/editor/editorSessionFactories'
import { acquireTextureResource, acquireTextureSetResource } from './textureEditorResource'

export function createTextureSession(context: EditorSessionFactoryContext): EditorSessionSetup {
  if (context.tab.kind !== 'image')
    throw new Error('Texture session factory received another tab kind.')
  const { services } = createSessionTools(context)
  const handle = context.tab.textureSetPath
    ? acquireTextureSetResource(
        context.tab.textureSetPath,
        context.resources,
        services,
        context.tab.path
      )
    : acquireTextureResource(context.tab.path, context.resources, services)
  return {
    resources: [handle],
    // Reads unsaved buffers, then the project, then vanilla, like every studio.
    context: () =>
      (context.services.getContext?.('texture') as TextureEditorContext | null | undefined) ?? null
  }
}
