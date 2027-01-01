import type {
  ImageEditPanelCallbacks,
  ImageEditPanelProps
} from '../../../../app/features/texture/texturePane'
import type {
  TextureResource,
  TextureSetResource
} from '../../../../app/features/texture/textureEditorResource'
import type { TexturePaneModel } from '../../../features/texture/contracts'
import type { PaneAdapterInput } from '~/workbench/editor/paneInput'
import { useStudioPane } from '../studioPane'

/** The pane for textures and texture sets. */
export const useTexturePane = (input: PaneAdapterInput) =>
  useStudioPane(
    input,
    'texture',
    session => session.tab.kind === 'image',
    (session, pane): TexturePaneModel => ({
      props: pane.props(() => {
        const incoming = input.props() as Partial<ImageEditPanelProps> & { readonly?: boolean }
        return {
          path: String(incoming.path ?? session.tab.path),
          context: incoming.readonly ? null : (incoming.context ?? null),
          viewState: incoming.viewState,
          objectUrl: incoming.objectUrl,
          footerHints: incoming.footerHints,
          lspConnection: incoming.lspConnection,
          lspClient: incoming.lspClient
        } as ImageEditPanelProps
      }),
      callbacks: pane.callbacks as () => ImageEditPanelCallbacks | undefined,
      commands: {
        ...pane.commands,
        resource: () =>
          session.resources.find(
            resource => resource.kind === 'binary' || resource.kind === 'collection'
          ) as TextureResource | TextureSetResource | undefined
      }
    })
  )
