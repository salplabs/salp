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
import { useNativeEditorAdapters } from './nativeAdapterRegistry'
import type { EditorPaneBinding } from './group'

export type WorkbenchPaneInput = {
  tab: IdeTab | null
  focused: boolean
  services: EditorPaneServices | null
  actions: EditorPaneActionBridge | null
  tabHost: TabHost
  currentTabs?: () => readonly IdeTab[]
  /** Canonical membership/selection query; a tab command revokes admission immediately. */
  isCurrentTab(tab: IdeTab, host: TabHost): boolean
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
  const { session, loading, error, retry, hostFor } = useTabSession(
    () => input.tab,
    () => input.tabHost,
    tab =>
      input.currentTabs ? (input.currentTabs().find(current => current.id === tab.id) ?? null) : tab
  )
  let active = true
  const isCurrent = (owner: EditorSession, paneKey: string) => {
    const host = hostFor(owner)
    return (
      active &&
      !!host &&
      input.isCurrentTab(owner.tab, host) &&
      host.get(owner.tab.id, owner.tab) === owner &&
      `${owner.tab.id}:${host.identity(owner.tab)}` === paneKey
    )
  }
  const currentSession = () => {
    const tab = input.tab
    const current = tab && input.tabHost.get(tab.id, tab)
    return current && input.isCurrentTab(current.tab, input.tabHost) ? current : null
  }
  const history = useEditorSessionBinding(session, currentSession)
  const actions = createMemo<EditorPaneActionBridge | null>(() => {
    const owner = session(),
      bridge = input.actions
    if (!owner || !bridge) return null
    const paneKey = `${owner.tab.id}:${input.tabHost.identity(owner.tab)}`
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
      input.tabHost.get(tab.id, tab) !== current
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
    input.tab ? `${input.tab.id}:${input.tabHost.identity(input.tab)}` : 'empty'
  )
  const props = createMemo(() => {
    const current = context()
    return current
      ? { ...current.session.definition.getProps(current), readonly: current.readonly }
      : {}
  })
  const registrations = () => {
    input.tabHost.definitionRevision()
    return (
      (input.tabHost.definitionRegistry as Partial<IdeFeatureCatalog> | null)?.nativeEditors ??
      ideContributions().nativeEditors
    )
  }
  const native = useNativeEditorAdapters(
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
      registered: native.native(),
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
  let pendingReveal: {
    key: string
    host: TabHost
    line?: number
    column?: number
    isCurrent?: () => boolean
  } | null = null
  const handle = () =>
    untrack(() => {
      const owner = currentSession()
      const paneKey = owner ? `${owner.tab.id}:${input.tabHost.identity(owner.tab)}` : ''
      return owner && native.ownsSession(owner, paneKey) ? native.handle() : null
    })
  createEffect(
    () => ({
      nativeHandle: native.handle(),
      key: key(),
      host: input.tabHost,
      focused: input.focused
    }),
    ({ nativeHandle, key, host, focused }) => {
      // Leaving a tab before its editor loads drops the request, so previewing it later keeps focus.
      if (pendingFocus?.key !== key) pendingFocus = null
      if (nativeHandle && pendingFocus) {
        const { mayFocus } = pendingFocus
        pendingFocus = null
        if (focused && mayFocus()) nativeHandle.focusEditor?.()
      }
      const reveal = pendingReveal
      if (reveal) {
        if (
          !focused ||
          reveal.key !== key ||
          reveal.host !== host ||
          reveal.isCurrent?.() === false
        ) {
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
  createEffect(native.handle, nativeHandle => () => {
    void nativeHandle?.persistTransientState?.()
  })
  onCleanup(() => {
    active = false
    pendingReveal = null
  })
  return {
    get panels() {
      return native.handle()?.panels
    },
    get capabilities() {
      return native.handle()?.capabilities
    },
    beforeClose: () => handle()?.beforeClose?.(),
    get format() {
      return input.services?.readonly ? undefined : handle()?.format
    },
    get canFormat() {
      return input.services?.readonly ? undefined : native.handle()?.canFormat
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
      pendingReveal = current
        ? null
        : { key: untrack(key), host: input.tabHost, line, column, isCurrent }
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
      !input.services?.readonly && Boolean(native.handle()?.canUndo?.() || history.canUndo()),
    canRedo: () =>
      !input.services?.readonly && Boolean(native.handle()?.canRedo?.() || history.canRedo()),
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
      return native.handle()?.canCopySelection
    },
    get canCutSelection() {
      return input.services?.readonly ? undefined : native.handle()?.canCutSelection
    },
    get canPasteClipboard() {
      return input.services?.readonly ? undefined : native.handle()?.canPasteClipboard
    },
    get selectAll() {
      return handle()?.selectAll
    },
    get revert() {
      return input.services?.readonly ? undefined : handle()?.revert
    },
    get reload() {
      return handle()?.reload
    }
  }
}
