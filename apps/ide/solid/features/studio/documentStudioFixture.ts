import { createEffect, createSignal } from 'solid-js'
import { savesWith } from '../../../test/savedFiles'
import { whenSettled } from '../../../app/runtime/settled'
import type { EditorSession } from '../../../app/workbench/editor/editorDefinitions'
import type { EditorPaneHandle } from '../../../app/workbench/editor/editorRegistry'
import { createDocumentResource } from '../../../app/workbench/resources/editorResources'
import { showSession } from '../../runtime/editor/sessionPane.fixture'
import type { DocumentStudioModel } from './documentStudio'
import { documentStudioPane } from './documentStudioPane'

export async function documentStudioFixture<P extends object>(
  kind: string,
  source: string,
  propsFor: (source: string) => P,
  initiallyReady = true,
  opened: Partial<EditorSession> = {}
) {
  let saved = source
  const resource = createDocumentResource({
    identity: `document:${kind}`,
    initialSource: source,
    save: savesWith(text => {
      saved = text
    })
  })
  await resource.flush()
  const viewState = {}
  const session = {
    tab: { id: 'view', kind, path: `${kind}.json` },
    resources: [resource],
    viewState,
    snapshotViewState: () => viewState,
    updateViewState: (edit: (draft: Record<string, unknown>) => void) => edit(viewState),
    ...opened
  } as unknown as EditorSession
  const [readonly, setReadonly] = createSignal(false)
  const [chrome, setChrome] = createSignal<EditorPaneHandle | null>(null)
  const adapter = showSession(
    {
      createPane: pane =>
        documentStudioPane(
          pane,
          () => {
            const { tab, readonly } = pane.context()
            return {
              path: tab.path,
              readonly,
              onStateChange() {},
              actionState: chrome()?.panels?.snapshot?.(),
              ...propsFor(resource.source.value)
            }
          },
          // The Dialogue and Particle editors also ignore changes to the toolbar state.
          ['actionState']
        )
    },
    initiallyReady ? session : null,
    { services: () => ({ readonly: readonly() }) }
  )
  const model = () => adapter.model<DocumentStudioModel<P>>()
  const watchProps = (changed: () => void) => {
    const read = model().props
    adapter.run(() => createEffect(read, changed, { defer: true }))
  }
  await whenSettled()
  return {
    session: adapter.session,
    selectSession: adapter.select,
    setReady: (ready: boolean) => adapter.select(ready ? session : null),
    setReadonly,
    setChrome,
    adapter,
    model,
    watchProps,
    resource,
    saved: () => saved,
    dispose() {
      adapter.dispose()
      resource.dispose()
    }
  }
}
