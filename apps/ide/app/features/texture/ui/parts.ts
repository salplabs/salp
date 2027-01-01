import {
  type EditorSessionFactoryContext,
  type SessionDefinition
} from '~/workbench/editor/editorDefinitions'
import { type IdeTextureTab } from '../textureContracts'
import { acquireTextureResource, acquireTextureSetResource } from '../textureEditorResource'
import { textureActionAdapter } from '../textureActionAdapter'
import { type ImageEditPanelCallbacks, type ImageEditPanelProps } from '../texturePane'
import { type PaneContent, type PaneFor } from '~/workbench/editor/paneInput'
import { studioPane } from '~/workbench/studio/ui/studioPane'
import { type TexturePaneModel } from './contracts'
import { editorParts } from '~/workbench/editor/defineEditor'
import { TextureEditor } from './TextureEditor'

export function createTextureSession(context: EditorSessionFactoryContext<IdeTextureTab>) {
  const { services } = context.resources
  const handle = context.tab.textureSetPath
    ? acquireTextureSetResource(context.tab.textureSetPath, context.resources, context.tab.path)
    : acquireTextureResource(context.tab.path, context.resources)
  return {
    resources: [handle],
    // Reads unsaved buffers, then the project, then vanilla, like every studio.
    context: services.contexts.texture
  }
}

export const textureSessionDefinition = {
  kind: 'image',
  createViewState: () => ({
    textureView: { tool: 'pencil' }
  }),
  createSession: createTextureSession,
  actionAdapter: textureActionAdapter
} satisfies SessionDefinition<IdeTextureTab>

/** The pane for textures and texture sets. */
export function texturePane(
  pane: PaneFor<typeof textureSessionDefinition>
): PaneContent<TexturePaneModel> {
  const { session } = pane
  const studio = studioPane(pane, (): ImageEditPanelProps & ImageEditPanelCallbacks => {
    const { tab, viewState, readonly, actions, lspConnection, lspClient } = pane.context()
    const context = session.context
    return {
      path: tab.path,
      context: readonly ? null : context,
      viewState,
      footerHints: actions.footerHints,
      lspConnection,
      lspClient,
      onTextureSetup: payload => context?.actions?.requestSetup({ ...payload, path: tab.path }),
      onStateChange: state => pane.emit({ type: 'state-change', state }),
      onOpenPath: path => pane.emit({ type: 'open-path', path, preview: false })
    }
  })
  return {
    open: () => ({
      ...studio,
      commands: {
        ...studio.commands,
        resource: () => session.resources[0]
      }
    })
  }
}

export const textureParts = editorParts({
  session: textureSessionDefinition,
  createPane: texturePane,
  component: TextureEditor
})
