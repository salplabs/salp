import { createMemo, createSignal } from 'solid-js'
import { createLifetime } from '../../../../app/runtime/owner'
import { whenSettled } from '../../../../app/runtime/settled'
import type { EditorSession } from '../../../../app/workbench/editor/editorDefinitions'
import type {
  EditorPaneHandle,
  EditorPaneRenderContext
} from '../../../../app/workbench/editor/editorRegistry'
import { createDocumentResource } from '../../../../app/workbench/resources/editorResources'
import type { CanonicalFeatureModel } from '../../../features/studio/canonicalFeature'
import type { NativePaneAdapterInput } from '../nativePaneInput'
import { useCanonicalFeaturePane } from './useCanonicalFeaturePane'

export async function canonicalFeatureFixture<P extends object>(
  kind: string,
  source: string,
  propsFor: (source: string) => P,
  initiallyReady = true,
  parse: (source: string) => unknown = JSON.parse,
  opened: Partial<EditorSession> = {}
) {
  let saved = source
  const resource = createDocumentResource<unknown>({
    identity: `document:${kind}`,
    initialSource: source,
    parse: async text => parse(text),
    save: async () => {
      saved = resource.snapshot().source
    }
  })
  await resource.flush()
  const scope = createLifetime()
  const result = scope.run(() => {
    const viewState = {}
    let selectedSession = {
      tab: { id: 'view', kind },
      resources: [resource],
      viewState,
      snapshotViewState: () => viewState,
      updateViewState: (edit: (draft: Record<string, unknown>) => void) => edit(viewState),
      ...opened
    } as unknown as EditorSession | null
    const session = createSignal(selectedSession)
    const selectSession = (next: EditorSession | null) => {
      selectedSession = next
      session[1](next)
    }
    const ready = createSignal(initiallyReady),
      readonly = createSignal(false),
      chrome = createSignal<EditorPaneHandle | null>(null)
    const events: unknown[][] = []
    const context = createMemo<EditorPaneRenderContext | null>(() => {
      void chrome[0]()?.panels?.snapshot?.()
      return ready[0]() && session[0]()
        ? ({
            session: session[0]()!,
            tab: session[0]()!.tab,
            readonly: readonly[0]()
          } as EditorPaneRenderContext)
        : null
    })
    const props = createMemo(() => ({
      actionState: context() && chrome[0]()?.panels?.snapshot?.(),
      onStateChange: (...args: unknown[]) => events.push(args),
      ...propsFor(resource.source.value)
    }))
    const adapter = useCanonicalFeaturePane(
      {
        key: createMemo(() => session[0]()?.tab.id ?? ''),
        session: session[0],
        context,
        props,
        loading: () => false,
        error: () => null,
        retry() {},
        isCurrent: (candidate: EditorSession, key: string) =>
          selectedSession === candidate && selectedSession.tab.id === key,
        binding: {}
      } as unknown as NativePaneAdapterInput,
      [kind],
      kind,
      // Fixture injects actionState chrome; features that use the same prop declare this in native.ts.
      { ignorePresentationKeys: ['actionState'] }
    )
    const model = () => adapter.pane()?.model as CanonicalFeatureModel<P>
    return { session, selectSession, ready, readonly, chrome, events, adapter, model }
  })
  await whenSettled()
  return {
    ...result,
    resource,
    saved: () => saved,
    dispose() {
      scope.dispose()
      resource.dispose()
    }
  }
}
