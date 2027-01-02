import { createMemo, createSignal, flush } from '@solidjs/signals'
import { createLifetime } from '~/shared/owner'
import type { EditorSession } from './editorDefinitions'
import type { PaneModel } from './editorPane'
import type { EditorPaneActionBridge, EditorPaneServices } from './editorRegistry'
import type { TabSession } from './useTabSession'
import type { EditorTab } from '~/workbench/tabs/editorTabs'
import { paneEditors, type PaneParts } from '../../../test/editors'
import { createEditorPane } from './pane'

type Options = {
  services?(): Partial<EditorPaneServices>
  isShown?(): boolean
  emit?: EditorPaneActionBridge['emit']
  /** What the group says while it has no session. */
  waiting?: Partial<Omit<TabSession, 'session'>>
  /** Runs in the owner of the pane, for what the workbench lends it. */
  provide?(): void
}

/** Shows sessions in the pane of the app, each with the editor that the test gives. */
export function showSession<Tab extends EditorTab = EditorTab>(
  parts: PaneParts<Tab>,
  first: EditorSession | null,
  { services = () => ({}), isShown, emit, waiting, provide }: Options = {}
) {
  // Commands ask for this one. What is published follows it.
  let current = first
  const [session, publish] = createSignal(first)
  const scope = createLifetime()
  const { pane, code, handle } = scope.run(() => {
    provide?.()
    const allServices = createMemo<EditorPaneServices>(() => ({
      readonly: false,
      fontSize: 13,
      tabSize: 4,
      onCursor() {},
      ...services()
    }))
    return createEditorPane({
      editors: paneEditors(parts),
      get tab() {
        return session()?.tab ?? null
      },
      session: { session, loading: () => false, error: () => null, retry() {}, ...waiting },
      get services() {
        return allServices()
      },
      actions: { state: {}, emit: emit ?? (() => {}) },
      tabHost: {
        connectPane: () => () => {},
        get: ((id: string) => (current?.tab.id === id ? current : null)) as never,
        identity: tab => tab.path
      },
      isCurrentTab: tab => current?.tab === tab,
      isShown
    })
  })
  flush()
  return {
    session,
    pane,
    /** The commands that the editor has connected. */
    handle,
    code,
    model<Model extends PaneModel>() {
      const shown = pane()
      if (shown?.type !== 'feature') throw new Error('The editor is not open.')
      return shown.model as Model
    },
    select(next: EditorSession | null) {
      current = next
      publish(next)
    },
    run: scope.run,
    dispose: scope.dispose
  }
}
