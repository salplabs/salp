import {
  createContext,
  createEffect,
  createMemo,
  createSignal,
  getContext,
  getOwner,
  onCleanup,
  untrack
} from '@solidjs/signals'
import type { EditorPaneHandle } from '../../app/workbench/editor/editorRegistry'
import type { NativeFeaturePane } from '../editor/nativePane'
import type { FeatureStudioModel } from '../featureStudio/featureStudioContracts'
import type { NativePaneAdapterInput } from './editor/nativePaneInput'
import { createNativePaneOwner } from './editor/nativePaneOwner'

/** The session's Create Feature model; one per workbench, shown by its tab. */
export const NativeFeatureStudioKey = createContext<FeatureStudioModel | null>(
  null,
  'native-feature-studio'
)

/**
 * The Create Feature tab's pane: the session's model, admitted for one tab
 * session. The presentation connects its handle (focus, the unsaved draft)
 * through the pane owner like any editor; a retired pane's commands are inert.
 */
export function useNativeFeatureStudioPane(input: NativePaneAdapterInput) {
  const model = getContext(NativeFeatureStudioKey)
  const [pane, setPane] = createSignal<NativeFeaturePane | null>(null)
  const [handle, setHandle] = createSignal<EditorPaneHandle | null>(null)
  const parent = getOwner()
  const admission = createMemo(
    () => ({ key: input.key(), session: input.session(), ready: !!input.context() }),
    { equals: (a, b) => a.key === b.key && a.session === b.session && a.ready === b.ready }
  )
  createEffect(admission, ({ key, session, ready }) =>
    untrack(() => {
      setPane(null)
      setHandle(null)
      if (!model || !ready || session?.tab.kind !== 'create-feature') return
      const owner = createNativePaneOwner(input, session, key, setHandle, parent)
      const commands = owner.current() ? model.commands : null
      if (!commands) return owner.dispose
      setPane({
        type: 'feature',
        renderer: 'create-feature',
        key,
        connectionId: Symbol('create-feature-pane'),
        model: {
          getSnapshot: model.getSnapshot,
          subscribe: model.subscribe,
          commands: {
            ...commands,
            connect: (presentation: EditorPaneHandle) => owner.connect(presentation)
          }
        }
      })
      return owner.dispose
    })
  )
  onCleanup(() => {
    setPane(null)
    setHandle(null)
  })
  return { pane, handle }
}
