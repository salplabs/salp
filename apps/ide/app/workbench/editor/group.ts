import {
  createEffect,
  createMemo,
  createSignal,
  onCleanup,
  setContext,
  untrack
} from '@solidjs/signals'
import { useToast } from '~/shell/notifications/useToast'
import { whenSettled } from '~/shared/settled'
import { actionContextKey, type ActionContext } from '~/shell/actions/actions'
import type { EditorActionGroup } from './editorActions'
import type { EditorSession } from './editorDefinitions'
import type { EditorPaneActionBridge, EditorPaneEvent, EditorPaneServices } from './editorRegistry'
import { useEditorSessionBinding } from './editorSessionContext'
import type { EditorGroupActions, EditorGroupInput, MountedGroup } from './groupInput'
import { createHistoryController } from './history'
import { isSourceDocumentTab, titleFromPath, type EditorTab } from '~/workbench/tabs/editorTabs'
import { externalImportGroups } from './localActionSources'
import { claimFocus } from './openingFocus'
import type { EditorGroupElements } from './paneInput'
import { tabCommandTargets, type EditorTabCommand } from './tabCommands'
import { createTabDrag } from '~/workbench/tabs/tabDrag'
import { createTabLabels } from '~/workbench/tabs/tabLabels'
import { createTabMenu } from '~/workbench/tabs/tabMenu'
import { useTabSession } from './useTabSession'
import { controlHints } from '~/workbench/editorPanels/controls'
import {
  createFooterHintApi,
  type FooterHint,
  type FooterHintApi
} from '~/workbench/editorPanels/footerHints'
import { isReadonlyTab } from '~/workbench/resources/resourceAccess'
import { createFeatureMenu, type FeatureMenu } from '~/workbench/tabs/featureMenu'
import { createGroupPanes } from './groupPanes'
import type { KeptStudios } from './keptStudios'
import { paneKey } from './pane'
import { createTabStrip } from '~/workbench/tabs/tabStrip'

/**
 * An editor group: its tabs, its toolbar and the editor of the tab that shows. `view` is for its
 * components, `commands` for the workspace.
 */
export function createEditorGroup(
  props: EditorGroupInput,
  actions: EditorGroupActions,
  keptStudios: KeptStudios
) {
  const toast = useToast()
  const { store, tabHost } = props
  const id = untrack(() => props.group.id)
  const [actionStateRevision, setActionStateRevision] = createSignal(0)
  const actionContext = (): ActionContext => ({
    hasProject: true,
    dirtyCount: tabHost.resources.unsavedCount(),
    editorFocused: true,
    actionRevision: actionStateRevision()
  })
  setContext(actionContextKey, actionContext)

  const labels = createTabLabels(props)
  const { featureNavigation, groupTabs } = labels
  const drag = createTabDrag(props, labels, actions)
  const menu = createTabMenu(props, labels, actions, {
    groupActionContext: actionContext,
    toggleTabGroup,
    reloadPreviewForTab,
    moveTabBy: drag.moveTabBy
  })
  const strip = createTabStrip(props, labels, menu, drag, actions, toggleTabGroup)

  function toggleTabGroup(tab: EditorTab) {
    const state = featureNavigation.state?.()
    const group = state?.groupForTab(tab.id)
    if (!state || !group) return
    featureNavigation.setOpen(tab, false)
    state.toggleExpanded(group.id)
    void whenSettled(strip.focusActive)
  }

  const activeTab = createMemo(() => {
    const { activeTabId } = props.group
    return (activeTabId && props.tabs.find(tab => tab.id === activeTabId)) || null
  })
  /** The tab for commands. It changes with them, before the published one. */
  const activeTabNow = () => store.getActiveTab(id) ?? null
  const tabSession = useTabSession(activeTab, tabHost, tab => store.getTab(tab.id) ?? null)
  const { session } = tabSession
  const sessionNow = () => {
    const tab = activeTabNow()
    return (tab && tabHost.get(tab.id, tab)) ?? null
  }

  const hintApis = new Map<string, FooterHintApi>()
  function hintsOf(tabId: string): FooterHintApi {
    const existing = hintApis.get(tabId)
    if (existing) return existing
    const api = createFooterHintApi(() => {
      if (activeTabNow()?.id === tabId) actions.setHints(api.get())
    })
    hintApis.set(tabId, api)
    return api
  }
  /** Editors that declare `controls` surface them in the controls dialog while their tab is active. */
  createEffect(
    () => ({ controls: session()?.definition.controls, tabId: activeTab()?.id }),
    ({ controls, tabId }) => {
      if (controls && tabId) return hintsOf(tabId).register(() => controlHints(controls(), tabId))
    }
  )
  createEffect(
    () => props.group.tabIds.slice(),
    tabIds => {
      const open = new Set(tabIds)
      for (const tabId of hintApis.keys()) if (!open.has(tabId)) hintApis.delete(tabId)
    },
    { defer: true }
  )
  onCleanup(() => hintApis.clear())
  const footerHints = (): FooterHint[] => {
    const { activeTabId } = props.group
    return activeTabId ? hintsOf(activeTabId).get() : []
  }

  function onPaneEvent(event: EditorPaneEvent, tabId?: string) {
    const target = tabId ? tabHost.get(tabId) : session()
    if (!target) return
    const { actionAdapter } = target.definition
    switch (event.type) {
      case 'state-change':
        if (target.updateViewState)
          target.updateViewState(draft => actionAdapter.writeState(draft, event.state))
        else actionAdapter.writeState(target.viewState, event.state)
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
    }
  }
  const paneActions = createMemo<EditorPaneActionBridge>(() => {
    const current = session()
    const tab = activeTab()
    return {
      state: current?.definition.actionAdapter.getState(current.viewState, current) ?? null,
      footerHints: tab ? hintsOf(tab.id) : null,
      emit: onPaneEvent
    }
  })
  const paneServices = createMemo<EditorPaneServices>(() => {
    const tab = activeTab()
    const hasSource =
      isSourceDocumentTab(tab) || (!!tab && tabHost.editors.tabs.usesLanguageServer(tab))
    return {
      readonly: !!tab && isReadonlyTab(tab),
      lspClient: props.lspClient,
      lspConnection: props.lspConnection,
      // Embedded inputs need the URI of the source that their tab edits.
      lspUri: tab && hasSource && props.toFileUri ? props.toFileUri(tab.path) : null,
      fontSize: props.fontSize,
      tabSize: props.tabSize,
      indentSpaces: props.indentSpaces,
      onCursor: actions.updateCursor
    }
  })
  const isReadonly = () => paneServices().readonly

  const [elements, setElements] = createSignal<EditorGroupElements | null>(null)
  createEffect(elements, elements => {
    if (elements) return drag.bindTabStrip(elements.tabs, elements.insertLine)
  })
  /** They live as long as the group has elements to show them in. */
  const panes = createMemo(() => {
    if (!elements()) return null
    return untrack(() =>
      createGroupPanes({
        editors: props.editors,
        get tab() {
          return activeTab()
        },
        session: tabSession,
        get services() {
          return paneServices()
        },
        get actions() {
          return paneActions()
        },
        tabHost,
        tabIds: () => props.group.tabIds,
        isCurrentTab: tab => activeTabNow() === tab,
        openTabNow: tabId =>
          store.getGroup(id)?.tabIds.includes(tabId) ? store.getTab(tabId) : undefined,
        keptStudios
      })
    )
  })
  /** The commands of the editor that shows, or null until it has connected. */
  const handle = createMemo(() => panes()?.shown().handle() ?? null)
  /** The same for running one. Null as soon as the tab is gone. */
  const handleNow = () => untrack(() => panes()?.shown())?.handleNow() ?? null

  type Waiting = {
    key: string | null
    mayFocus?(): boolean
    reload?: { session: EditorSession | null }
    reveal?: { line?: number; column?: number; isCurrent?(): boolean }
  }
  const shownKey = createMemo(() => {
    const tab = activeTab()
    return tab && paneKey(tabHost, tab)
  })
  let waiting: Waiting | null = null
  /** For when the editor connects. Leaving the tab drops it, so a later visit does none of it. */
  function wait(request: Omit<Waiting, 'key'>) {
    const key = untrack(shownKey)
    waiting = { ...(waiting?.key === key ? waiting : null), ...request, key }
  }
  createEffect(
    () => ({ handle: handle(), key: shownKey(), focused: props.focused }),
    ({ handle, key, focused }) => {
      if (waiting?.key !== key) waiting = null
      if (!waiting) return
      if (!focused) delete waiting.reveal
      if (!handle) return
      const { mayFocus, reload, reveal } = waiting
      waiting = null
      if (focused && mayFocus?.()) handle.focusEditor?.()
      if (reload && (!reload.session || reload.session === sessionNow())) void handle.reload?.()
      if (reveal && reveal.isCurrent?.() !== false)
        handle.revealPosition?.(reveal.line, reveal.column)
    }
  )
  onCleanup(() => (waiting = null))

  function focusEditor() {
    const current = handleNow()
    if (!current) wait({ mayFocus: claimFocus() })
    else if (current.focusEditor) current.focusEditor()
    else untrack(elements)?.pane.focus()
  }
  function revealPosition(line?: number, column?: number, isCurrent?: () => boolean) {
    if (isCurrent?.() === false) return
    const current = handleNow()
    if (current) current.revealPosition?.(line, column)
    else wait({ reveal: { line, column, isCurrent } })
  }
  function reload(tab: EditorTab, session = tabHost.get(tab.id, tab)) {
    if (!tabHost.editors.tabs.isReloadableTab(tab) || activeTabNow() !== tab) return
    if (session && session !== sessionNow()) return
    const current = handleNow()
    if (current) void current.reload?.()
    else wait({ reload: { session: session ?? null } })
  }
  function reloadPreviewForTab({ id, kind }: EditorTab) {
    const isShown = id === props.group.activeTabId
    if (!isShown) actions.activateTab(id)
    const tab = activeTabNow()
    if (tab?.id !== id || tab.kind !== kind) return
    // The pane follows the selection once that is published.
    if (isShown) reload(tab)
    else void whenSettled(() => reload(tab))
  }

  createEffect(
    () => ({ tabId: props.group.activeTabId, focused: props.focused, hints: footerHints() }),
    ({ tabId, focused, hints }, previous) => {
      let departed = false
      actions.setHints(hints)
      strip.scrollToActive()
      if (tabId && tabId !== previous?.tabId && focused && !props.preservesFocus())
        void whenSettled(() => {
          if (!departed && activeTabNow()?.id === tabId && store.getFocusedGroupId() === id)
            focusEditor()
        })
      return () => {
        departed = true
      }
    }
  )
  createEffect(groupTabs, strip.scrollToActive)

  const toolbar = createMemo<EditorActionGroup[]>(() => {
    void actionStateRevision()
    const current = session()
    const tab = activeTab()
    if (!current || !tab) return []
    const { actionAdapter } = current.definition
    return [
      ...externalImportGroups(tab.path, tabHost.resources.services.importExternalFile, cause =>
        toast.add({
          title: 'Could not import file',
          description: cause instanceof Error ? cause.message : String(cause),
          color: 'error'
        })
      ),
      ...actionAdapter.createGroups(
        {
          session: current,
          activeTab: tab,
          pane: handle,
          onOpenSource: path => actions.openPath({ path, preview: false }),
          openers: props.editors.openers,
          onOpenWith: actions.openWith,
          onReloadPreview: () => reload(current.tab, current)
        },
        actionAdapter.getState(current.viewState, current)
      )
    ]
  })
  const controls = createMemo(() => {
    const current = session()
    return current?.definition.toolbarControls?.(current, handle) ?? []
  })

  // An editor can have a history of its own. All others share that of their session.
  const sessionHistory = useEditorSessionBinding(session, sessionNow)
  const history = createHistoryController({
    canUndo: () => !isReadonly() && !!(handle()?.canUndo?.() || sessionHistory.canUndo()),
    canRedo: () => !isReadonly() && !!(handle()?.canRedo?.() || sessionHistory.canRedo()),
    undo() {
      if (isReadonly()) return
      const current = handleNow()
      if (current?.undo) current.undo()
      else void sessionHistory.undo()
    },
    redo() {
      if (isReadonly()) return
      const current = handleNow()
      if (current?.redo) current.redo()
      else void sessionHistory.redo()
    }
  })

  const canOpenTabMenu = () => {
    const tab = activeTab()
    return !!tab && props.focused && (featureNavigation.available(tab) || !!labels.tabGroup(tab))
  }
  const targetsOf = (command: EditorTabCommand) =>
    tabCommandTargets(command, groupTabs(), activeTab())
  const commands: MountedGroup = {
    handle,
    handleNow,
    isReadonly,
    focusEditor,
    revealPosition,
    history,
    toolbar,
    footerHints,
    canOpenTabMenu,
    openTabMenu() {
      if (!canOpenTabMenu()) return false
      menu.setTabMenuOpen(activeTab()!, true)
      return true
    },
    canRunTabCommand: command => !!targetsOf(command),
    runTabCommand(command) {
      const targets = targetsOf(command)
      if (!targets) return false
      if (command === 'next' || command === 'previous') {
        actions.activateTab(targets[0]!.id)
        strip.scrollToActive()
      } else if (command === 'close') actions.requestClose(targets[0]!.id)
      else actions.requestCloseMany(targets.map(tab => tab.id))
      return true
    }
  }

  const view = {
    id,
    activeTabId: () => props.group.activeTabId,
    focused: () => props.focused,
    focus: actions.focus,
    canSplit: () => props.canSplit,
    split: actions.splitRight,
    fontSize: () => props.fontSize,
    /** `restoring`: saved tabs shown while the workspace restore loads them. */
    kind: (): 'file' | 'feature' | 'empty' | 'restoring' => {
      const current = activeTab()
      if (!current) return 'empty'
      return current.kind === 'file' ? 'file' : 'feature'
    },
    /** The file to go back to while it is empty. */
    lastFile: () => {
      const path = props.recentFiles()[0]
      return path ? { path, name: titleFromPath(path) } : null
    },
    openFile: (path: string) => actions.openPath({ path, preview: false }),
    /** What its active tab opens in, such as `file` or `agent`. */
    editor: () => activeTab()?.kind ?? null,
    /** What the shared pane shows. A studio has its own, and this one is empty meanwhile. */
    pane: () => panes()?.shared.pane() ?? null,
    studios: () => panes()?.studios() ?? [],
    code: () => panes()?.shared.code() ?? null,
    /** Lends the group its elements until the returned function runs. */
    bind(next: EditorGroupElements) {
      setElements(() => next)
      return () => {
        setElements(current => (current === next ? null : current))
      }
    },
    dropHint: drag.dropHint,
    ...strip.view,
    /** Null while saved tabs are restored. */
    menu: createFeatureMenu(props, labels, menu, actions) as FeatureMenu | null,

    toolbar,
    /** Its tab still loads, so the place of the toolbar that was there stays. */
    keepsToolbar: () => {
      const shown = panes()?.shown().pane()
      return !!activeTab() && (!shown || shown.type === 'loading')
    },
    controls,
    actionContext
  }
  return { view, commands }
}
export type EditorGroup = ReturnType<typeof createEditorGroup>['view']
export type EditorSection = ReturnType<EditorGroup['sections']>[number]
export type ShownTab = ReturnType<EditorSection['tabs']>[number]

export type EditorWorkspace = {
  groups(): readonly EditorGroup[]
  widths(): readonly string[]
  minSplitPercent: number
  /** Every group's width in percent, in order; only a committed layout persists. */
  setLayout(layout: number[], commit?: boolean): void
  resetWidths(): void
}
