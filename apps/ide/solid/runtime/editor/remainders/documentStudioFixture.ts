import { createEffect, createMemo, createSignal } from 'solid-js'
import { createLifetime } from '../../../../app/runtime/owner'
import { whenSettled } from '../../../../app/runtime/settled'
import type { EditorSession } from '../../../../app/workbench/editor/editorDefinitions'
import type {
  EditorPaneHandle,
  EditorPaneRenderContext
} from '../../../../app/workbench/editor/editorRegistry'
import { createDocumentResource } from '../../../../app/workbench/resources/editorResources'
import type { DocumentStudioModel } from '../../../features/studio/documentStudio'
import type { PaneAdapterInput } from '~/workbench/editor/paneInput'
import { useDocumentStudioPane } from './useDocumentStudioPane'

export async function documentStudioFixture<P extends object>(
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
    readValue: doc => parse(doc.text.toString()),
    save: async () => {
      saved = resource.snapshot().source
    }
  })
  await resource.flush()
  const scope = createLifetime()
  const result = scope.run(() => {
    const viewState = {}
    let selectedSession = {
      tab: { id: 'view', kind, path: `${kind}.json` },
      resources: [resource],
      viewState,
      snapshotViewState: () => viewState,
      updateViewState: (edit: (draft: Record<string, unknown>) => void) => edit(viewState),
      ...opened
    } as unknown as EditorSession | null
    const [session, setSession] = createSignal(selectedSession)
    const selectSession = (next: EditorSession | null) => {
      selectedSession = next
      setSession(next)
    }
    const [ready, setReady] = createSignal(initiallyReady)
    const [readonly, setReadonly] = createSignal(false)
    const [chrome, setChrome] = createSignal<EditorPaneHandle | null>(null)
    const context = createMemo<EditorPaneRenderContext | null>(() => {
      void chrome()?.panels?.snapshot?.()
      const current = session()
      return ready() && current
        ? ({ session: current, tab: current.tab, readonly: readonly() } as EditorPaneRenderContext)
        : null
    })
    const props = createMemo(() => ({
      path: session()?.tab.path,
      onStateChange() {},
      actionState: context() && chrome()?.panels?.snapshot?.(),
      ...propsFor(resource.source.value)
    }))
    const adapter = useDocumentStudioPane(
      {
        key: createMemo(() => session()?.tab.id ?? ''),
        session,
        context,
        props,
        loading: () => false,
        error: () => null,
        retry() {},
        isCurrent: (candidate: EditorSession, key: string) =>
          selectedSession === candidate && selectedSession.tab.id === key,
        binding: {}
      } as unknown as PaneAdapterInput,
      [kind],
      kind,
      // The Dialogue and Particle editors also ignore changes to the toolbar state.
      { ignorePresentationKeys: ['actionState'] }
    )
    const model = () => adapter.pane()?.model as DocumentStudioModel<P>
    const watchProps = (changed: () => void) => {
      const read = model().props
      scope.run(() => createEffect(read, changed, { defer: true }))
    }
    return { session, selectSession, setReady, setReadonly, setChrome, adapter, model, watchProps }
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
