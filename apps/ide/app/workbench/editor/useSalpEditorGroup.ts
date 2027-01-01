import { whenSettled } from '~/runtime/settled'
import { isReadonlyResourcePath } from '../resources/resourceAccess'
import { externalImportGroups } from './localActionSources'
import {
  createEffect,
  createMemo,
  createSignal,
  onCleanup,
  setContext,
  untrack
} from '@solidjs/signals'
import { useToast } from '~/composables/useToast'
import type { LanguageServerConnection } from '@salplabs/ide-runtime/protocol'
import type { EditorAction, EditorActionGroup } from './editorActions'
import type {
  EditorPaneActionBridge,
  EditorPaneEvent,
  EditorPaneHandle,
  SourcePosition
} from './editorRegistry'
import { controlHints } from '../panels/controls'
import { createFooterHintApi, type FooterHint, type FooterHintApi } from '../panels/footerHints'
import {
  actionContextKey,
  invokeAction,
  actionIsAvailable,
  type ActionContext
} from '~/utils/actions'
import { createHistoryController, type HistoryController } from './history'
import type { IdeLanguageClient } from '../lsp/ideLanguageClient'
import type { EditorGroup } from './ideGroups'
import { isSourceDocumentTab, type IdeTab } from './ideTabs'
import type { TabHost } from './tabHost'
import { useTabSession } from './useTabSession'
import { tabCommandTargets, type EditorTabCommand } from './tabCommands'
import { createTabLabels } from './tabLabels'
import { createTabMenu } from './tabMenu'
import { createTabDrag } from './tabDrag'

export type SalpEditorGroupInput = {
  group: EditorGroup
  tabs: IdeTab[]
  currentTabs?: () => readonly IdeTab[]
  currentGroup?: () => EditorGroup | undefined
  isFocusedGroup?: () => boolean
  /** The tab activating now was opened without taking keyboard focus. */
  preservesFocus?: () => boolean
  /** Open documents by path. */
  documentIds: ReadonlyMap<string, string>
  focused: boolean
  isCurrentTab?: (tab: IdeTab) => boolean
  readonly: boolean
  lspClient: IdeLanguageClient | null
  lspConnection: LanguageServerConnection | null
  parseJsonc?: (source: string) => Promise<unknown> | unknown
  toFileUri: ((path: string) => string) | null
  isSaving: (documentId: string) => boolean
  canSplit: boolean
  canSplitTab?: (tabId: string) => boolean
  otherGroups: Array<{ id: string; label: string }>
  fontSize: number
  tabSize: number
  /** Spaces per level in the project's files; null for tabs. */
  indentSpaces?: number | null
  /** Optional path → tab icon (Bridge fileDefinition / pack color). */
  resolveFileIcon: ((path: string) => { icon: string; color?: string }) | null
  /** Workspace-owned tab runtime shared by every editor group. */
  tabHost: TabHost
}
export type EditorGroupActions = {
  focus(): void
  activateTab(tabId: string): void
  pin(tabId: string): void
  unpin(tabId: string): void
  requestClose(tabId: string): void
  requestCloseMany(tabIds: readonly string[]): void
  updateCursor(cursor: { line: number; column: number }): void
  splitRight(): void
  moveTab(move: {
    tabId: string
    toGroupId: string
    index?: number
    targetTabGroupId?: string | null
  }): void
  groupTab(pair: { tabId: string; targetTabId: string }): void
  splitTab(split: { tabId: string; side: 'before' | 'after' }): void
  openPath(file: { path: string; preview?: boolean; targetGroupId?: string }): void
  openSource(path: string, position?: SourcePosition): void
  openWith(request: Omit<Extract<EditorPaneEvent, { type: 'open-with' }>, 'type'>): void
  revealPath(path: string): void
  setHints(hints: FooterHint[]): void
}

export function useSalpEditorGroup(props: SalpEditorGroupInput, actions: EditorGroupActions) {
  const toast = useToast()
  let pendingReload: ((panel: EditorPaneHandle) => void) | null = null
  const [pane, setPane] = createSignal<EditorPaneHandle | null>(null)
  const [actionStateRevision, setActionStateRevision] = createSignal(0)
  const groupActionContext = (): ActionContext => ({
    hasProject: true,
    dirtyCount: props.tabHost.resources.unsavedCount(),
    editorFocused: true,
    actionRevision: actionStateRevision()
  })
  const footerHintApis = new Map<string, FooterHintApi>()
  setContext(actionContextKey, groupActionContext)

  const labels = createTabLabels(props)
  const { featureNavigation, groupTabs, tabGroup } = labels
  const drag = createTabDrag(props, labels, actions)
  const { moveTabBy, tabList } = drag
  const menu = createTabMenu(props, labels, actions, {
    groupActionContext,
    toggleTabGroup,
    reloadPreviewForTab,
    moveTabBy
  })
  const { requestClose, setTabMenuOpen } = menu

  function canOpenTabMenu(): boolean {
    const tab = activeTab()
    return !!tab && props.focused && (featureNavigation.available(tab) || !!tabGroup(tab))
  }
  function openTabMenu(): boolean {
    if (!canOpenTabMenu()) return false
    setTabMenuOpen(activeTab()!, true)
    return true
  }
  function canRunTabCommand(command: EditorTabCommand): boolean {
    return !!tabCommandTargets(command, groupTabs(), activeTab())
  }
  function runTabCommand(command: EditorTabCommand): boolean {
    const targets = tabCommandTargets(command, groupTabs(), activeTab())
    if (!targets) return false
    if (command === 'next' || command === 'previous') {
      onSelectTab(targets[0]!)
      scrollActiveTabIntoView()
    } else if (command === 'close') requestClose(targets[0]!)
    else actions.requestCloseMany(targets.map(tab => tab.id))
    return true
  }
  function toggleTabGroup(tab: IdeTab) {
    const state = featureNavigation.state?.()
    const group = state?.groupForTab(tab.id)
    if (!state || !group) return
    featureNavigation.setOpen(tab, false)
    state.toggleExpanded(group.id)
    void whenSettled(() => {
      const selected = tabList()?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]')
      selected?.focus({ preventScroll: true })
      scrollActiveTabIntoView()
    })
  }

  function tabIndex(tab: IdeTab): number {
    return groupTabs().findIndex(item => item.id === tab.id)
  }

  let scrollFrame = 0
  /** Measures once in the next frame, so a tab change lays the page out only for that frame. */
  function scrollActiveTabIntoView() {
    scrollFrame ||= requestAnimationFrame(() => {
      scrollFrame = 0
      const list = tabList()
      const active = list?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]')
      if (!list || !active) return

      const bounds = active.getBoundingClientRect()
      const tabStart = bounds.left - list.getBoundingClientRect().left + list.scrollLeft
      const tabEnd = tabStart + bounds.width
      const viewStart = list.scrollLeft
      const viewEnd = viewStart + list.clientWidth

      if (tabStart < viewStart) {
        list.scrollTo({ left: tabStart, behavior: 'smooth' })
      } else if (tabEnd > viewEnd) {
        list.scrollTo({ left: tabEnd - list.clientWidth, behavior: 'smooth' })
      }
    })
  }
  onCleanup(() => cancelAnimationFrame(scrollFrame))

  const activeTab = createMemo(() => {
    const id = props.group.activeTabId
    if (!id) {
      return null
    }
    return props.tabs.find(tab => tab.id === id) ?? null
  })

  const { session: activeSession } = useTabSession(
    () => activeTab(),
    props.tabHost,
    tab =>
      props.currentTabs ? (props.currentTabs().find(current => current.id === tab.id) ?? null) : tab
  )

  /** Tabs that edit a source document; their embedded inputs need its LSP URI. */
  const activeSourceTab = createMemo((): IdeTab | null => {
    const tab = activeTab()
    return isSourceDocumentTab(tab) || tab?.lifecycle?.languageSource ? tab : null
  })

  const activeLspUri = createMemo(() => {
    const tab = activeSourceTab()
    if (!tab || !props.toFileUri) {
      return null
    }
    return props.toFileUri(tab.path)
  })

  const localActionGroups = createMemo<EditorActionGroup[]>(() => {
    void actionStateRevision()
    const session = activeSession()
    const tab = activeTab()
    if (!session || !tab) return []
    const state = session.definition.actionAdapter.getState(session.viewState, session)
    const groups = session.definition.actionAdapter.createGroups(
      {
        session,
        activeTab: tab,
        pane: pane(),
        onOpenSource: path => actions.openPath({ path, preview: false }),
        onOpenWith: actions.openWith,
        onReloadPreview: () => requestReload(session.tab, session)
      },
      state
    )
    groups.unshift(
      ...externalImportGroups(
        tab.path,
        props.tabHost.resources.services.importExternalFile,
        cause =>
          toast.add({
            title: 'Could not import file',
            description: cause instanceof Error ? cause.message : String(cause),
            color: 'error'
          })
      )
    )
    return groups
  })

  const toolbarControls = createMemo(() => {
    const session = activeSession()
    return session?.definition.toolbarControls?.(session, pane()) ?? []
  })

  function footerHintApiFor(tabId: string): FooterHintApi {
    const existing = footerHintApis.get(tabId)
    if (existing) return existing
    const api = createFooterHintApi(() => {
      if (
        (props.currentGroup ? props.currentGroup() : untrack(() => props.group))?.activeTabId ===
        tabId
      ) {
        actions.setHints(api.get())
      }
    })
    footerHintApis.set(tabId, api)
    return api
  }

  /** Editors that declare `controls` surface them in the controls dialog while their tab is active. */
  createEffect(
    () => ({ controls: activeSession()?.definition.controls, tabId: activeTab()?.id }),
    ({ controls, tabId }) => {
      if (!controls || !tabId) return
      return footerHintApiFor(tabId).register(() => controlHints(controls(), tabId))
    }
  )

  function getFooterHints(): FooterHint[] {
    const tabId = props.group.activeTabId
    if (!tabId) return []
    return footerHintApiFor(tabId).get()
  }

  createEffect(
    () => {
      const tabId = props.group.activeTabId
      return { tabId, focused: props.focused, hints: tabId ? footerHintApiFor(tabId).get() : [] }
    },
    ({ tabId, focused, hints }, previous) => {
      if (previous && previous.tabId !== tabId) pendingReload = null
      let departed = false
      actions.setHints(hints)
      scrollActiveTabIntoView()
      if (tabId && tabId !== previous?.tabId && focused && !props.preservesFocus?.()) {
        void whenSettled(() => {
          const group = props.currentGroup ? props.currentGroup() : untrack(() => props.group)
          const ownsFocus = props.isFocusedGroup?.() ?? untrack(() => props.focused)
          if (!departed && group?.activeTabId === tabId && ownsFocus) pane()?.focusEditor?.()
        })
      }
      return () => {
        departed = true
      }
    }
  )

  createEffect(
    () => props.group.tabIds.slice(),
    tabIds => {
      const activeIds = new Set(tabIds)
      for (const tabId of footerHintApis.keys()) {
        if (!activeIds.has(tabId)) footerHintApis.delete(tabId)
      }
    },
    { defer: true }
  )

  function handlePaneEvent(event: EditorPaneEvent, sessionId?: string) {
    const session = sessionId ? props.tabHost.get(sessionId) : activeSession()
    if (!session) return
    switch (event.type) {
      case 'state-change':
        if (session.updateViewState)
          session.updateViewState(draft =>
            session.definition.actionAdapter.writeState(draft, event.state)
          )
        else session.definition.actionAdapter.writeState(session.viewState, event.state)
        setActionStateRevision(previous => previous + 1)
        return
      case 'open-path':
        actions.openPath({ path: event.path, preview: event.preview })
        return
      case 'open-source':
        actions.openSource(event.path, event.position)
        return
      case 'open-with':
        actions.openWith({
          openerId: event.openerId,
          path: event.path,
          split: event.split,
          options: event.options
        })
        return
    }
  }

  function currentTabCommand(): IdeTab | null {
    const group = props.currentGroup ? props.currentGroup() : props.group
    return (props.currentTabs?.() ?? props.tabs).find(tab => tab.id === group?.activeTabId) ?? null
  }

  function bindPane(panel: EditorPaneHandle | null) {
    setPane(() => panel)
    if (panel && pendingReload) {
      const reload = pendingReload
      pendingReload = null
      reload(panel)
    }
    return () => setPane(previous => (previous === panel ? null : previous))
  }

  function reloadPreviewForTab(tab: IdeTab) {
    const switching = tab.id !== props.group.activeTabId
    if (switching) actions.activateTab(tab.id)
    const current = currentTabCommand()
    if (current?.id === tab.id && current.kind === tab.kind)
      requestReload(current, props.tabHost.get(tab.id, current), switching)
  }

  function requestReload(tab: IdeTab, session: ReturnType<TabHost['get']>, switching = false) {
    if (!tab.lifecycle?.reloadable || currentTabCommand() !== tab) return
    const host = props.tabHost
    const current = () =>
      currentTabCommand() === tab &&
      (!session || host.get(tab.id, tab) === session) &&
      (props.isCurrentTab?.(tab) ?? true)

    // Switching to a background tab can replace the pane, so check again and read the pane only
    // now.
    const request = () => {
      if (!current()) return
      const panel = pane()
      if (panel) void panel.reload?.()
      else
        pendingReload = panel => {
          if (current()) void panel.reload?.()
        }
    }
    if (switching) void whenSettled(request)
    else request()
  }

  createEffect(groupTabs, scrollActiveTabIntoView)

  onCleanup(() => {
    pendingReload = null
    footerHintApis.clear()
  })

  const paneActions = createMemo<EditorPaneActionBridge>(() => {
    const session = activeSession(),
      tab = activeTab()
    return {
      state: session ? session.definition.actionAdapter.getState(session.viewState, session) : null,
      footerHints: tab ? footerHintApiFor(tab.id) : null,
      emit: handlePaneEvent
    }
  })

  const paneServices = createMemo(() => ({
    readonly:
      props.readonly ||
      activeTab()?.readonly === true ||
      isReadonlyResourcePath(activeTab()?.path ?? ''),
    lspClient: props.lspClient,
    lspConnection: props.lspConnection,
    parseJsonc: props.parseJsonc,
    lspUri: activeLspUri(),
    fontSize: props.fontSize,
    tabSize: props.tabSize,
    indentSpaces: props.indentSpaces,
    onCursor: actions.updateCursor
  }))

  function onSelectTab(tab: IdeTab) {
    actions.activateTab(tab.id)
  }

  function onTabMouseDown(event: MouseEvent) {
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) {
      return
    }
    // Stop the group from taking focus before a drag starts.
    event.stopPropagation()
  }

  function onTabClick(event: MouseEvent, tab: IdeTab) {
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) {
      return
    }
    onSelectTab(tab)
  }

  function onPinTab(tab: IdeTab) {
    if (tab.preview) {
      actions.pin(tab.id)
    }
  }

  function onTabKeydown(event: KeyboardEvent, tab: IdeTab) {
    if (event.altKey && (event.key === 'ArrowLeft' || event.key === 'ArrowRight')) {
      if (moveTabBy(tab, event.key === 'ArrowLeft' ? -1 : 1)) event.preventDefault()
      return
    }
    if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) {
      event.preventDefault()
      onSelectTab(tab)
      setTabMenuOpen(tab, true)
      return
    }
    const list = groupTabs()
    const index = tabIndex(tab)
    if (index < 0) return
    const next =
      event.key === 'ArrowRight'
        ? (index + 1) % list.length
        : event.key === 'ArrowLeft'
          ? (index - 1 + list.length) % list.length
          : event.key === 'Home'
            ? 0
            : event.key === 'End'
              ? list.length - 1
              : null
    if (next === null) return
    event.preventDefault()
    onSelectTab(list[next]!)
  }

  function findAction(groups: EditorActionGroup[], id: string): EditorAction | null {
    for (const group of groups) {
      for (const entry of group.entries ?? group.actions) {
        if ('type' in entry) continue
        const action = entry
        if (action.id === id) return action
        const nested = action.submenu
          ? typeof action.submenu === 'function'
            ? action.submenu()
            : action.submenu
          : []
        const found = findAction(nested, id)
        if (found) return found
      }
    }
    return null
  }

  function runHistoryAction(id: 'work.undo' | 'work.redo'): boolean {
    const action = id === 'work.undo' ? pane()?.undo : pane()?.redo
    if (!action) return false
    action()
    return true
  }

  function runEditorAction(id: string): boolean {
    if (id === 'work.undo' || id === 'work.redo') return runHistoryAction(id)
    if (!props.focused) return false
    const action = findAction(localActionGroups(), id)
    if (!action?.run || !actionIsAvailable(action, groupActionContext())) return false
    void invokeAction(action, groupActionContext())
    return true
  }

  function canRunEditorAction(id: string): boolean {
    if (id === 'work.undo') return !!pane()?.canUndo?.()
    if (id === 'work.redo') return !!pane()?.canRedo?.()
    if (!props.focused) return false
    const action = findAction(localActionGroups(), id)
    return !!action?.run && actionIsAvailable(action, groupActionContext())
  }

  return {
    pane,
    bindPane,
    openTabMenu,
    canOpenTabMenu,
    runTabCommand,
    canRunTabCommand,
    runEditorAction,
    canRunEditorAction,
    getHistoryController: (): HistoryController =>
      createHistoryController({
        canUndo: () => !!pane()?.canUndo?.(),
        canRedo: () => !!pane()?.canRedo?.(),
        undo: () => {
          runHistoryAction('work.undo')
        },
        redo: () => {
          runHistoryAction('work.redo')
        }
      }),
    getFooterHints,
    ...labels,
    ...menu,
    ...drag,
    toolbarControls,
    toggleTabGroup,
    activeTab,
    actionContext: groupActionContext,
    localActionGroups,
    paneActions,
    paneServices,
    onSelectTab,
    onTabMouseDown,
    onTabClick,
    onPinTab,
    onTabKeydown
  }
}
