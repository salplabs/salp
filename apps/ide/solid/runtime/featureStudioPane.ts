import {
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
import { FeatureStudioKey, type FeatureStudioModel } from './featureStudio'
import type { NativePaneAdapterInput } from './editor/nativePaneInput'
import { createNativePaneOwner } from './editor/nativePaneOwner'

export type FeatureStudioPaneModel = {
  studio: FeatureStudioModel
  /** The tab's focus and unsaved draft. Returns the disconnect. */
  connect(handle: EditorPaneHandle): () => void
}

/**
 * The Create Feature tab's pane: the session's model, admitted for one tab
 * session. The presentation connects its handle (focus, the unsaved draft)
 * through the pane owner like any editor.
 */
export function useNativeFeatureStudioPane(input: NativePaneAdapterInput) {
  const model = getContext(FeatureStudioKey)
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
      if (!owner.current()) return owner.dispose
      setPane({
        type: 'feature',
        renderer: 'create-feature',
        key,
        connectionId: Symbol('create-feature-pane'),
        model: { studio: model, connect: owner.connect } satisfies FeatureStudioPaneModel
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
