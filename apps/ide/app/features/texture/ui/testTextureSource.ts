import { createSignal } from '@solidjs/signals'
import type { EditorSession } from '../../../workbench/editor/editorDefinitions'
import type { ImageEditPanelProps } from '../texturePane'
import type { TextureResource, TextureSetResource } from '../textureEditorResource'
import { showSession } from '../../../../solid/runtime/editor/pane.fixture'
import type { TexturePaneModel } from './contracts'
import { texturePane } from './texturePane'

/** Shows a texture in the same pane as the app. */
export function testTextureSource(
  props: ImageEditPanelProps,
  resource: TextureResource | TextureSetResource
) {
  const [readonly, setReadonly] = createSignal(false)
  const session = {
    tab: { id: 'texture', kind: 'image', path: props.path },
    resources: [resource],
    context: props.context,
    viewState: props.viewState ?? {}
  } as unknown as EditorSession
  const shown = showSession({ createPane: texturePane }, session, {
    services: () => ({
      readonly: readonly(),
      lspConnection: props.lspConnection,
      lspClient: props.lspClient
    })
  })
  return {
    model: shown.model<TexturePaneModel>(),
    handle: shown.handle,
    pane: shown.pane,
    setReadonly,
    dispose: shown.dispose
  }
}
