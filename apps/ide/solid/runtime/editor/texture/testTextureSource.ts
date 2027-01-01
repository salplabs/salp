import { createMemo, createSignal, flush } from '@solidjs/signals'
import { createLifetime as createOwnerScope } from '~/runtime/owner'
import type { EditorSession } from '../../../../app/workbench/editor/editorDefinitions'
import type { ImageEditPanelProps } from '../../../../app/features/texture/texturePane'
import type {
  TextureResource,
  TextureSetResource
} from '../../../../app/features/texture/textureEditorResource'
import { useTexturePane } from './useTexturePane'
import type { TexturePaneModel } from '../../../features/texture/contracts'
import type { PaneAdapterInput } from '~/workbench/editor/paneInput'

/** Creates a texture pane with the same adapter as the app. */
export function testTextureSource(
  props: ImageEditPanelProps,
  resource: TextureResource | TextureSetResource
) {
  const scope = createOwnerScope()
  const [readonly, setReadonly] = createSignal(false)
  const session = {
    tab: { kind: 'image', path: props.path },
    resources: [resource]
  } as unknown as EditorSession
  const adapter = scope.run(() =>
    useTexturePane({
      key: () => 'texture',
      session: () => session,
      isCurrent: (value, paneKey) => value === session && paneKey === 'texture',
      retry() {},
      loading: () => false,
      error: () => null,
      binding: {} as PaneAdapterInput['binding'],
      props: createMemo(() => ({ ...props, readonly: readonly() })),
      context: () => null
    } satisfies PaneAdapterInput)
  )!
  flush()
  return {
    model: adapter.pane()!.model as TexturePaneModel,
    handle: adapter.handle,
    pane: adapter.pane,
    setReadonly,
    dispose: () => scope.dispose()
  }
}
