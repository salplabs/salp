import { createEffect, createMemo, onCleanup, untrack } from '@solidjs/signals'
import { retainReadonlyResourcePath } from '~/workbench/resources/resourceAccess'
import type { IdeTab } from '~/workbench/editor/ideTabs'
import type { EditorSession } from '~/workbench/editor/editorDefinitions'
import type {
  EditorPaneActionBridge,
  EditorPaneHandle,
  EditorPaneRenderContext,
  EditorPaneServices
} from '~/workbench/editor/editorRegistry'
import type { TabHost } from '~/workbench/editor/tabHost'
import { claimFocus } from '~/workbench/editor/openingFocus'
import { useTabSession } from '~/workbench/editor/useTabSession'
import { paneViewState } from '~/workbench/editor/paneViewState'
import { useEditorSessionBinding } from '~/workbench/editor/editorSessionContext'
import { ideContributions } from '~/workbench/editor/ideCompositionStore'
import type { IdeFeatureCatalog } from '~/workbench/editor/ideFeatureCatalog'
import { usePaneAdapters } from './paneAdapters'
import type { EditorPaneBinding } from '~/workbench/editor/paneInput'

export type WorkbenchPaneInput = {
  tab: IdeTab | null
  focused: boolean
  services: EditorPaneServices | null
  actions: EditorPaneActionBridge | null
  tabHost: TabHost
  currentTabs?: () => readonly IdeTab[]
  /** Canonical membership/selection query; a tab command revokes admission immediately. */
  isCurrentTab(tab: IdeTab): boolean
  /** Whether the user sees the pane. A hidden one saves its state, but opens nothing. */
  isShown?(): boolean
  binding: EditorPaneBinding
}

/** Connect a retained canonical tab session to its native presentation owner. */
export function createWorkbenchPane(input: WorkbenchPaneInput): EditorPaneHandle {
  createEffect(
    () => ({ path: input.tab?.path, readonly: input.services?.readonly }),
    ({ path, readonly }) => {
      if (path && readonly) return retainReadonlyResourcePath(path)
    }
  )
  const { tabHost } = input
  const { session, loading, error, retry } = useTabSession(
    () => input.tab,
    tabHost,
    tab =>
      input.currentTabs ? (input.currentTabs().find(current => current.id === tab.id) ?? null) : tab
  )
  let active = true
  const isCurrent = (owner: EditorSession, paneKey: string) =>
    active &&
    input.isCurrentTab(owner.tab) &&
    tabHost.get(owner.tab.id, owner.tab) === owner &&
    `${owner.tab.id}:${tabHost.identity(owner.tab)}` === paneKey
  const currentSession = () => {
    const tab = input.tab
    const current = tab && tabHost.get(tab.id, tab)
    return current && input.isCurrentTab(current.tab) ? current : null
  }
  const history = useEditorSessionBinding(session, currentSession)
  const actions = createMemo<EditorPaneActionBridge | null>(() => {
    const owner = session(),
      bridge = input.actions
    if (!owner || !bridge) return null
    const paneKey = `${owner.tab.id}:${tabHost.identity(owner.tab)}`
    return {
      ...bridge,
      emit: event => {
        if (!isCurrent(owner, paneKey)) return
        const isShown = untrack(() => input.isShown?.() ?? true)
        if (isShown || event.type === 'state-change') bridge.emit(event, owner.tab.id)
      }
    }
  })
  const context = createMemo<EditorPaneRenderContext | null>(() => {
    const current = session(),
      services = input.services,
      tab = input.tab,
      bridge = actions()
    if (
      !current ||
      !services ||
      !tab ||
      !bridge ||
      current.tab.id !== tab.id ||
      tabHost.get(tab.id, tab) !== current
    )
      return null
    return {
      ...services,
      tab,
      session: current,
      viewState: paneViewState(current),
      actions: bridge
    }
  })
  const key = createMemo(() =>
    input.tab ? `${input.tab.id}:${tabHost.identity(input.tab)}` : 'empty'
  )
  const props = createMemo(() => {
    const current = context()
    return current
      ? { ...current.session.definition.getProps(current), readonly: current.readonly }
      : {}
  })
  const registrations = () => {
    tabHost.definitionRevision()
    return (
      (tabHost.definitionRegistry as Partial<IdeFeatureCatalog> | null)?.paneRegistrations ??
      ideContributions().paneRegistrations
    )
  }
  const adapters = usePaneAdapters(
    {
      kind: createMemo(() => input.tab?.kind ?? null),
      key,
      session,
      context,
      props,
      loading,
      error,
      retry,
      isCurrent,
      binding: input.binding
    },
    registrations
  )
  createEffect(
    () => ({
      kind: input.tab?.kind,
      pending: loading(),
      failure: error(),
      registered: adapters.hasAdapter(),
      key: key()
    }),
    ({ kind, pending, failure, registered, key }) => {
      if (kind && !registered && !pending)
        input.binding.showPane({
          type: 'error',
          key,
          message: failure ?? `No native editor is registered for ${kind}.`,
          retry
        })
    }
  )
  let pendingFocus: { key: string; mayFocus: () => boolean } | null = null
  let pendingReload: { key: string; owner: EditorSession | null } | null = null
  let pendingReveal: {
    key: string
    line?: number
    column?: number
    isCurrent?: () => boolean
  } | null = null
  const handle = () =>
    untrack(() => {
      const owner = currentSession()
      const paneKey = owner ? `${owner.tab.id}:${tabHost.identity(owner.tab)}` : ''
      return owner && adapters.ownsSession(owner, paneKey) ? adapters.handle() : null
    })
  createEffect(
    () => ({
      paneHandle: adapters.handle(),
      key: key(),
      focused: input.focused
    }),
    ({ paneHandle, key, focused }) => {
      // Leaving a tab before its editor loads drops the request, so previewing it later keeps focus.
      if (pendingFocus?.key !== key) pendingFocus = null
      if (paneHandle && pendingFocus) {
        const { mayFocus } = pendingFocus
        pendingFocus = null
        if (focused && mayFocus()) paneHandle.focusEditor?.()
      }
      const reload = pendingReload
      if (reload) {
        if (
          reload.key !== key ||
          (reload.owner && currentSession() !== reload.owner) ||
          input.isShown?.() === false
        ) {
          pendingReload = null
        } else if (paneHandle && handle() === paneHandle) {
          pendingReload = null
          void paneHandle.reload?.()
        }
      }
      const reveal = pendingReveal
      if (reveal) {
        if (!focused || reveal.key !== key || reveal.isCurrent?.() === false) {
          pendingReveal = null
        } else {
          const current = handle()
          if (current) {
            pendingReveal = null
            current.revealPosition?.(reveal.line, reveal.column)
          }
        }
      }
    }
  )
  // Saves before a replacement is published. It must not depend on the focus: saving copies the
  // state of the tab.
  createEffect(adapters.handle, paneHandle => () => {
    void paneHandle?.persistTransientState?.()
  })
  onCleanup(() => {
    active = false
    pendingReload = null
    pendingReveal = null
  })
  return {
    get panels() {
      return adapters.handle()?.panels
    },
    get capabilities() {
      return adapters.handle()?.capabilities
    },
    beforeClose: () => handle()?.beforeClose?.(),
    get format() {
      return input.services?.readonly ? undefined : handle()?.format
    },
    get canFormat() {
      return input.services?.readonly ? undefined : adapters.handle()?.canFormat
    },
    focusEditor() {
      const current = handle()
      if (!current) pendingFocus = { key: untrack(key), mayFocus: claimFocus() }
      else if (current.focusEditor) current.focusEditor()
      else untrack(() => input.binding.elements())?.pane.focus()
    },
    revealPosition(line, column, isCurrent) {
      if (!active || isCurrent?.() === false) return
      const current = handle()
      // The tab can be active before its lazy renderer has attached a handle.
      pendingReveal = current ? null : { key: untrack(key), line, column, isCurrent }
      current?.revealPosition?.(line, column)
    },
    flush: () => handle()?.flush?.(),
    hasPendingEdits: () => handle()?.hasPendingEdits?.() ?? false,
    persistTransientState: () => handle()?.persistTransientState?.(),
    undo: () => {
      if (input.services?.readonly) return
      const current = handle()
      if (current?.undo) current.undo()
      else void history.undo()
    },
    redo: () => {
      if (input.services?.readonly) return
      const current = handle()
      if (current?.redo) current.redo()
      else void history.redo()
    },
    canUndo: () =>
      !input.services?.readonly && Boolean(adapters.handle()?.canUndo?.() || history.canUndo()),
    canRedo: () =>
      !input.services?.readonly && Boolean(adapters.handle()?.canRedo?.() || history.canRedo()),
    get copySelection() {
      return handle()?.copySelection
    },
    get cutSelection() {
      return input.services?.readonly ? undefined : handle()?.cutSelection
    },
    get pasteClipboard() {
      return input.services?.readonly ? undefined : handle()?.pasteClipboard
    },
    get canCopySelection() {
      return adapters.handle()?.canCopySelection
    },
    get canCutSelection() {
      return input.services?.readonly ? undefined : adapters.handle()?.canCutSelection
    },
    get canPasteClipboard() {
      return input.services?.readonly ? undefined : adapters.handle()?.canPasteClipboard
    },
    get selectAll() {
      return handle()?.selectAll
    },
    get revert() {
      return input.services?.readonly ? undefined : handle()?.revert
    },
    reload() {
      if (!active || input.isShown?.() === false) return
      const current = handle()
      if (current) return current.reload?.()
      pendingReload = { key: untrack(key), owner: currentSession() }
    }
  }
}
