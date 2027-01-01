import {
  createEffect,
  createMemo,
  createSignal,
  getOwner,
  onCleanup,
  untrack,
  type Owner
} from '@solidjs/signals'
import { createLifetime } from '~/runtime/owner'
import { shallowEqual } from '~/utils/shallowEqual'
import { shownComponent } from '~/workbench/editor/defineEditor'
import { editorCatalog } from '~/workbench/editor/editorCatalog'
import type { EditorSession } from '~/workbench/editor/editorDefinitions'
import type { EditorPane, FeaturePane, PaneStatus } from '~/workbench/editor/editorPane'
import type {
  EditorPaneActionBridge,
  EditorPaneHandle,
  EditorPaneRenderContext,
  EditorPaneServices
} from '~/workbench/editor/editorRegistry'
import type { IdeTab } from '~/workbench/editor/ideTabs'
import type { EditorPaneBinding, SessionPane } from '~/workbench/editor/paneInput'
import { paneViewState } from '~/workbench/editor/paneViewState'
import type { TabHost } from '~/workbench/editor/tabHost'
import type { TabSession } from '~/workbench/editor/useTabSession'

export type SessionPaneInput = {
  readonly tab: IdeTab | null
  /** The session of the tab, which the group has acquired. */
  session: TabSession
  readonly services: EditorPaneServices
  readonly actions: EditorPaneActionBridge
  tabHost: Pick<TabHost, 'get' | 'identity'>
  /** Whether the group has the tab, according to the plain state that commands change first. */
  isCurrentTab(tab: IdeTab): boolean
  /** Whether the user sees the pane. A hidden one saves its state, but opens nothing. */
  isShown?(): boolean
  binding: Pick<EditorPaneBinding, 'showCode'>
}

const keyOf = ({ tabHost }: SessionPaneInput, tab: IdeTab) => `${tab.id}:${tabHost.identity(tab)}`

/** An editor that has given its commands to the workbench. */
type Connection = {
  handle: EditorPaneHandle
  panels: EditorSession['panels']
  isSaved?: boolean
}

/**
 * A session in the group. Everything that it creates ends with `close`, and the editor saves its
 * state before that.
 */
function openSession(
  input: SessionPaneInput,
  session: EditorSession,
  key: string,
  parent: Owner | null
) {
  const lifetime = createLifetime(parent)
  let isOpen = true
  let connected: Connection | null = null
  const [connection, publish] = createSignal<Connection | null>(null, { ownedWrite: true })
  const isCurrentNow = () =>
    untrack(
      () =>
        isOpen &&
        input.isCurrentTab(session.tab) &&
        input.tabHost.get(session.tab.id, session.tab) === session &&
        keyOf(input, session.tab) === key
    )
  const connect = (next: Connection | null) => {
    if (connected?.panels && session.panels === connected.panels) delete session.panels
    connected = next
    publish(next)
    if (next?.panels) session.panels = next.panels
  }
  const save = (connection: Connection | null) => {
    if (!connection || connection.isSaved) return
    connection.isSaved = true
    void connection.handle.persistTransientState?.()
  }
  const emit: EditorPaneActionBridge['emit'] = event => {
    if (!isCurrentNow()) return
    const isShown = untrack(() => input.isShown?.() ?? true)
    if (isShown || event.type === 'state-change')
      untrack(() => input.actions).emit(event, session.tab.id)
  }
  const shown = lifetime.run(() => {
    // Its component can also leave on its own, when the group moves in the layout.
    createEffect(connection, connection => () => save(connection))
    const viewState = paneViewState(session)
    const context = createMemo<EditorPaneRenderContext>(last => {
      const { tab, services, actions } = input
      // The group can show another tab already, while this one still saves its state.
      if (last && (!tab || input.tabHost.get(tab.id, tab) !== session)) return last
      return { ...services, tab: tab ?? session.tab, session, viewState, actions }
    })
    const parts = editorCatalog().parts(session.tab.kind)!
    const pane: SessionPane = {
      key,
      session,
      context,
      isCurrentNow,
      emit,
      updateViewState(edit) {
        if (isOpen) session.updateViewState?.(edit)
      },
      connect(handle, panels) {
        if (!isCurrentNow()) return () => {}
        const connection = { handle, panels }
        connect(connection)
        return () => {
          if (connected === connection) connect(null)
        }
      },
      showCode: input.binding.showCode
    }
    if (parts.createText) return { content: parts.createText(pane) }
    const { isReady = () => true, open } = parts.createPane(pane)
    const component = shownComponent(parts.component)
    const ready = createMemo<boolean | PaneStatus>(isReady)
    const [feature, show] = createSignal<FeaturePane | null>(null, { ownedWrite: true })
    return {
      content: createMemo(() => {
        const status = ready()
        return typeof status === 'object' ? status : feature()
      }),
      isReady: createMemo(() => ready() === true),
      /** Builds the editor. Returns what closes it again. */
      open() {
        const opened = createLifetime(lifetime.owner)
        const model = opened.run(() => {
          const model = open()
          onCleanup(() => {
            save(connected)
            connect(null)
          })
          return model
        })
        show({ type: 'feature', key, connectionId: Symbol(session.tab.kind), component, model })
        return () => {
          opened.dispose()
          show(null)
        }
      }
    }
  })
  return {
    ...shown,
    handle: () => connection()?.handle ?? null,
    isCurrentNow,
    close() {
      try {
        save(connected)
      } finally {
        isOpen = false
        connect(null)
        lifetime.dispose()
      }
    }
  }
}

/** Shows the session of one tab after the other. */
export function createSessionPane(input: SessionPaneInput) {
  const { session } = input.session
  const owner = getOwner()
  const key = createMemo(() => (input.tab ? keyOf(input, input.tab) : 'empty'))
  const selected = createMemo(() => ({ session: session(), key: key() }), { equals: shallowEqual })
  // The pane of the last tab must outlive this computation, because it saves its state first.
  const active = createMemo(() => {
    const { session, key } = selected()
    return session ? openSession(input, session, key, owner) : null
  })
  // In this order, so the last editor has saved before the next one reads.
  createEffect(active, opened => () => opened?.close())
  createEffect(
    () => (active()?.isReady?.() ? active() : null),
    ready => ready?.open?.()
  )
  const pane = createMemo<EditorPane | null>(() => {
    const opened = active()
    if (opened) return opened.content()
    if (input.session.loading()) return { type: 'loading', key: key(), message: 'Loading editor…' }
    const message = input.session.error()
    return message ? { type: 'error', key: key(), message, retry: input.session.retry } : null
  })
  return { key, active, pane }
}
