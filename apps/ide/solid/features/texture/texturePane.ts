import type {
  TextureEditorContext,
  IdeTextureTab
} from '../../../app/features/texture/textureContracts'
import type {
  TextureResource,
  TextureSetResource
} from '../../../app/features/texture/textureEditorResource'
import type {
  ImageEditPanelCallbacks,
  ImageEditPanelProps
} from '../../../app/features/texture/texturePane'
import { editorSessionContext } from '~/workbench/editor/editorDefinitions'
import type { PaneContent, SessionPane } from '~/workbench/editor/paneInput'
import { studioPane } from '../studio/studioPane'
import type { TexturePaneModel } from './contracts'

/** The pane for textures and texture sets. */
export function texturePane(pane: SessionPane<IdeTextureTab>): PaneContent<TexturePaneModel> {
  const { session } = pane
  const studio = studioPane(pane, (): ImageEditPanelProps & ImageEditPanelCallbacks => {
    const { tab, viewState, readonly, actions, lspConnection, lspClient } = pane.context()
    const context = editorSessionContext<TextureEditorContext>(session)
    return {
      path: tab.path,
      context: readonly ? null : context,
      viewState,
      objectUrl: tab.objectUrl,
      footerHints: actions.footerHints,
      lspConnection,
      lspClient,
      onTextureUpdated: payload => context?.actions?.updatePreview(payload),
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
        resource: () =>
          session.resources.find(
            resource => resource.kind === 'binary' || resource.kind === 'collection'
          ) as TextureResource | TextureSetResource | undefined
      }
    })
  }
}
