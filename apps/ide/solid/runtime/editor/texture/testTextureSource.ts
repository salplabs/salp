import {
  flush,
  createMemo as createDerived,
  createSignal as createShallowCell
} from '@solidjs/signals'
import { createLifetime as createOwnerScope } from '~/runtime/owner'
import type { EditorSession } from '../../../../app/workbench/editor/editorDefinitions'
import type { ImageEditPanelProps } from '../../../../app/features/texture/texturePane'
import type {
  TextureResource,
  TextureSetResource
} from '../../../../app/features/texture/textureEditorResource'
import { useNativeTexturePane } from './useNativeTexturePane'
import type { TexturePaneModel } from '../../../features/texture/contracts'
import type { NativePaneAdapterInput } from '../nativePaneInput'

/** Tests use the same canonical-only publication adapter as a real pane session. */
export function testTextureSource(
  props: ImageEditPanelProps,
  resource: TextureResource | TextureSetResource
) {
  const scope = createOwnerScope()
  const session = createShallowCell<EditorSession>({
    tab: { kind: 'image', path: props.path },
    resources: [resource]
  } as unknown as EditorSession)
  const adapter = scope.run(() =>
    useNativeTexturePane({
      key: () => 'texture',
      session: session[0],
      isCurrent: (value, paneKey) => value === session[0]() && paneKey === 'texture',
      retry() {},
      loading: () => false,
      error: () => null,
      binding: {} as NativePaneAdapterInput['binding'],
      props: createDerived(() => props as Record<string, unknown>),
      context: createDerived(() => null)
    } satisfies NativePaneAdapterInput)
  )!
  flush()
  return {
    model: adapter.pane()!.model as TexturePaneModel,
    handle: adapter.handle,
    dispose: () => scope.dispose()
  }
}
