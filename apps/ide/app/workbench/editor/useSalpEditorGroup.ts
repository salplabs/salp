import { announce } from '@salpland/ui'
import { whenSettled } from '~/runtime/settled'
import { isReadonlyResourcePath } from '../resources/resourceAccess'
import { externalImportGroups } from './localActionSources'
import {
  createEffect,
  createMemo,
  createSignal,
  getContext,
  getOwner,
  onCleanup,
  setContext,
  untrack
} from '@solidjs/signals'
import { useToast } from '~/composables/useToast'
import type { LSPClient } from '@salpland/codemirror-lsp'
import type { LanguageServerConnection } from '@salpland/ide-runtime/protocol'
import type { EditorAction, EditorActionGroup } from './editorActions'
import type { EditorPaneActionBridge, EditorPaneEvent, EditorPaneHandle } from './editorRegistry'
import { controlHints } from '../panels/controls'
import { createFooterHintApi, type FooterHint, type FooterHintApi } from '../panels/footerHints'
import { menuSectionsFromActions, type IdeMenuSections } from '~/utils/contextMenu'
import {
  actionContextKey,
  invokeAction,
  actionIsAvailable,
  type ActionContext,
  type IdeAction,
  type IdeActionGroup
} from '~/utils/actions'
import { createHistoryController, type HistoryController } from './history'
import type { EditorColorMode, EditorTheme } from '../codemirror/editorTheme'
import type { IdeLspWorkspace } from '../lsp/ideLspWorkspace'
import type { EditorDocument, EditorGroup } from './ideGroups'
import { isSourceDocumentTab, type IdeTab } from './ideTabs'
import { isEditableTab, type TabHost } from './tabHost'
import { useTabSession } from './useTabSession'
import { useFeatureTabNavigation } from './useFeatureTabNavigation'
import { FeatureTabProjectKey } from './featureTabProject'
import { SavedTabGroupsKey } from './useSavedTabGroups'
import { normalizeDocumentPath } from './documentIdentity'
import type { FeatureTabMenuMember } from './featureTabMenuTypes'
import { createCommandBarFileIndex, commandBarFileGroups } from '~/components/commandBarItems'
import { salpDrag, type SalpDragPayload } from '../drag'
import { salpDropHover } from './dnd'
import { tabCommandTargets, type EditorTabCommand } from './tabCommands'

/** Leading tab glyph for non-text editors; `primary` marks Salp's visual editors. */
const EDITOR_TAB_KIND_ICONS: Partial<Record<IdeTab['kind'], { icon: string; primary?: boolean }>> =
  {
    audio: { icon: 'i-lucide-audio-lines' },
    diff: { icon: 'i-lucide-git-compare' }
  }
/** Kind tags for tabs whose title carries a `Kind · name` prefix without a feature presentation. */
const EDITOR_TAB_KIND_TAGS: Partial<Record<IdeTab['kind'], string>> = { diff: 'Diff' }

export type SalpEditorGroupInput = {
  group: EditorGroup
  tabs: IdeTab[]
  currentTabs?: () => readonly IdeTab[]
  currentGroup?: () => EditorGroup | undefined
  isFocusedGroup?: () => boolean
  /** The tab activating now was opened without taking keyboard focus. */
  preservesFocus?: () => boolean
  documentsById: Map<string, EditorDocument>
  focused: boolean
  isCurrentTab?: (tab: IdeTab, host: TabHost) => boolean
  readonly: boolean
  colorMode?: EditorColorMode
  theme?: EditorTheme | null
  lspClient: LSPClient | null
  lspConnection: LanguageServerConnection | null
  lspWorkspace: IdeLspWorkspace | null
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
export type SalpEditorGroupEmits = {
  focus: []
  select: [tabId: string]
  pin: [tabId: string]
  unpin: [tabId: string]
  'request-close': [payload: { tabId: string; path: string; dirty: boolean; documentId: string }]
  'request-close-many': [
    payload: Array<{ tabId: string; path: string; dirty: boolean; documentId: string }>
  ]
  'update:cursor': [payload: { line: number; column: number }]
  'split-right': []
  'move-tab': [
    payload: { tabId: string; toGroupId: string; index?: number; targetTabGroupId?: string | null }
  ]
  'group-tab': [payload: { tabId: string; targetTabId: string }]
  'split-tab': [payload: { tabId: string; side: 'before' | 'after' }]
  'open-path': [payload: { path: string; preview?: boolean; targetGroupId?: string }]
  'open-source': [path: string]
  'open-with': [request: Omit<Extract<EditorPaneEvent, { type: 'open-with' }>, 'type'>]
  'reveal-path': [path: string]
  'footer-hints-change': [hints: FooterHint[]]
}
export function useSalpEditorGroup(
  props: SalpEditorGroupInput,
  emit: <K extends keyof SalpEditorGroupEmits>(event: K, ...args: SalpEditorGroupEmits[K]) => void
) {
  const featureProject = getOwner() ? (getContext(FeatureTabProjectKey) ?? null) : null
  const savedGroups = getOwner() ? (getContext(SavedTabGroupsKey) ?? null) : null
  const toast = useToast()
  const headerMenuGroupId = createSignal<string | null>(null)
  const fileQuery = createSignal('')
  const renameGroup = createSignal<{ id: string; name: string } | null>(null)
  const fileIndex = createMemo(() => createCommandBarFileIndex(featureProject?.files?.() ?? []))
  const addFilesLoading = createMemo(() => featureProject?.filesLoading?.() ?? false)
  const addFilesError = createMemo(() => featureProject?.filesError?.() ?? null)
  function retryHeaderMenu(tab: IdeTab) {
    if (tabGroup(tab)?.featureKey) void featureNavigation.retry()
    else {
      void featureNavigation.retry()
      void featureProject?.refreshFiles?.()
    }
  }
  function tabMenuMode(tab: IdeTab): 'connected' | 'add-files' {
    const record = tabGroup(tab)
    return record && record.featureKey === null ? 'add-files' : 'connected'
  }
  function setTabMenuOpen(tab: IdeTab, value: boolean) {
    const browseFeatures = tabMenuMode(tab) !== 'add-files'
    if (value) {
      headerMenuGroupId[1](() => null)
      if (!browseFeatures) {
        fileQuery[1](() => '')
        void featureProject?.refreshFiles?.()
      }
    }
    featureNavigation.setOpen(tab, value, browseFeatures)
  }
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
    else emit('request-close-many', targets.map(tabClosePayload))
    return true
  }
  function onTabGroupContextMenu(event: MouseEvent | KeyboardEvent, tab: IdeTab) {
    event.preventDefault()
    event.stopPropagation()
    const record = tabGroup(tab)
    if (!record) return
    headerMenuGroupId[1](() => record.id)
    fileQuery[1](() => '')
    void featureNavigation.open(tab, !!record.featureKey)
    if (!record.featureKey) void featureProject?.refreshFiles?.()
  }
  async function submitGroupName(name: string) {
    const target = renameGroup[0]()
    renameGroup[1](() => null)
    const state = featureNavigation.state?.()
    const record = target && state?.get(target.id)
    if (!state || !record || record.featureKey !== null) return
    const renamed = savedGroups
      ? await savedGroups.renameOpenGroup(record.id, name)
      : state.rename(record.id, name)
    if (!renamed && featureNavigation.state?.() === state && state.get(record.id) === record) {
      toast.add({
        title: 'Could not rename tab group',
        description: savedGroups?.error[0]() ?? undefined,
        color: 'error'
      })
    }
  }
  async function saveTabGroup(id: string) {
    if (!savedGroups) return
    const record = featureNavigation.state?.().get(id)
    if (record?.savedGroupId) {
      if (savedGroups.syncMode() === 'manual' && !savedGroups.isSyncing(record.savedGroupId))
        await syncTabGroup(id)
      return
    }
    const saved = await savedGroups.save(id)
    toast.add(
      saved
        ? { title: 'Tab group saved', color: 'success' }
        : {
            title: 'Could not save tab group',
            description: savedGroups.error[0]() ?? undefined,
            color: 'error'
          }
    )
  }
  async function syncTabGroup(id: string) {
    const state = featureNavigation.state?.()
    const record = state?.get(id)
    if (!savedGroups || !state || !record?.savedGroupId) return
    const synced = await savedGroups.syncOpenGroup(id)
    if (featureNavigation.state?.() !== state || state.get(id) !== record) return
    toast.add(
      synced
        ? { title: 'Tab group saved', color: 'success' }
        : {
            title: 'Could not save tab group',
            description: savedGroups.error[0]() ?? undefined,
            color: 'error'
          }
    )
  }
  const paneRef = createSignal<EditorPaneHandle | null>(null)
  const actionStateRevision = createSignal(0)
  const groupActionContext = (): ActionContext => ({
    hasProject: true,
    dirtyCount: props.tabs.filter(tab => 'dirty' in tab && tab.dirty).length,
    editorGroupId: props.group.id,
    editorFocused: true,
    actionRevision: actionStateRevision[0]()
  })
  const footerHintApis = new Map<string, FooterHintApi>()
  let tabInsertIndex: number | null = null
  let tabGroupDropTarget: HTMLElement | null = null
  const tablistEl = createSignal<HTMLElement | null>(null)
  const tabInsertLineEl = createSignal<HTMLElement | null>(null)

  setContext(actionContextKey, groupActionContext)

  function syncTabInsertLine(index: number | null) {
    const line = tabInsertLineEl[0]()
    const list = tablistEl[0]()
    if (!line || !list) {
      return
    }
    if (index == null || groupTabs().length === 0) {
      line.style.opacity = '0'
      return
    }
    const tabs = list.querySelectorAll<HTMLElement>('.salp-editor-tab')
    const listRect = list.getBoundingClientRect()
    let x: number
    if (index >= tabs.length) {
      const last = tabs[tabs.length - 1]
      x = last ? last.getBoundingClientRect().right - listRect.left : 0
    } else {
      const tab = tabs[index]
      x = tab ? tab.getBoundingClientRect().left - listRect.left : 0
    }
    line.style.opacity = '1'
    line.style.transform = `translateX(${Math.max(0, x - 1)}px)`
  }

  function setTabInsertIndex(index: number | null) {
    if (tabInsertIndex === index) {
      syncTabInsertLine(index)
      return
    }
    tabInsertIndex = index
    syncTabInsertLine(index)
  }

  const featureNavigation = useFeatureTabNavigation({
    tabs: () => props.tabs,
    currentTabs: props.currentTabs,
    groupId: () => props.group.id,
    activeTabId: () => props.group.activeTabId,
    resolveFileIcon: path => props.resolveFileIcon?.(path) ?? fileIcon(path)
  })
  const addFileItems = createMemo<FeatureTabMenuMember[]>(() => {
    const anchor = featureNavigation.tab()
    const record = anchor && tabGroup(anchor)
    if (
      !anchor ||
      !record ||
      (headerMenuGroupId[0]() ? record.featureKey !== null : tabMenuMode(anchor) !== 'add-files')
    )
      return []
    const members = record.tabIds.flatMap(id => props.tabs.find(item => item.id === id) ?? [])
    const memberIndex = createCommandBarFileIndex(
      members.map(item => ({ path: tabPath(item), label: item.title }))
    )
    const matches = new Set(
      commandBarFileGroups(memberIndex, fileQuery[0]()).flatMap(group => group.items)
    )
    const listed = new Set(members.map(item => normalizeDocumentPath(tabPath(item))))
    const retained = members.flatMap((item, index): FeatureTabMenuMember[] => {
      if (!matches.has(memberIndex[index]!.item)) return []
      const icon = tabIcon(item)
      return [
        {
          tabId: item.id,
          path: tabPath(item),
          label: item.title,
          description: tabPath(item),
          editors: featureNavigation.editors(tabPath(item)),
          openedTabId: item.id,
          openedTabLabel: record.label,
          icon: icon.name,
          color: icon.style?.color,
          added: true,
          current: item.id === props.group.activeTabId,
          dirty: props.tabHost.readDirty(item.id)
        }
      ]
    })
    const projectFiles = commandBarFileGroups(fileIndex(), fileQuery[0]()).flatMap(group =>
      group.items.flatMap((item): FeatureTabMenuMember[] => {
        if (item.entry.kind !== 'file' || listed.has(normalizeDocumentPath(item.entry.path)))
          return []
        const path = item.entry.path
        const retained = members.find(tab => featureNavigation.represents(tab, path))
        const opened =
          retained ??
          props.tabs.find(
            tab => featureNavigation.available(tab) && featureNavigation.represents(tab, path)
          )
        return [
          {
            path: item.entry.path,
            label: item.label,
            description: item.description,
            openedTabId: opened?.id,
            openedTabLabel: opened ? (tabGroup(opened)?.label ?? opened.title) : undefined,
            tabId: retained?.id,
            added: !!retained,
            current:
              !!retained &&
              retained.id === props.group.activeTabId &&
              normalizeDocumentPath(tabPath(retained)) === normalizeDocumentPath(path),
            dirty: featureProject?.isDirty(item.entry.path)
          }
        ]
      })
    )
    return [...retained, ...projectFiles]
  })
  const groupTabs = createMemo(() => {
    const groups = featureNavigation.state?.()
    groups?.read()
    return (
      groups?.visibleTabs(props.group.id) ??
      props.group.tabIds.flatMap(id => props.tabs.find(tab => tab.id === id) ?? [])
    )
  })
  const tabSections = createMemo(() => {
    const groups = featureNavigation.state?.()
    groups?.read()
    return (
      groups?.renderSections(props.group.id) ??
      groupTabs().map(tab => ({ key: tab.id, group: null, tabs: [tab], collapsed: false }))
    )
  })

  function tabMorphId(tab: IdeTab): string {
    const group = featureNavigation.state?.().groupForTab(tab.id)
    return `tab:${props.group.id}:${group && !group.expanded ? group.id : tab.id}`
  }

  function tabGroup(tab: IdeTab) {
    return (
      featureNavigation
        .state?.()
        .read()
        .groups.find(group => group.tabIds.includes(tab.id)) ?? null
    )
  }

  function tabGroupCollapsed(tab: IdeTab): boolean {
    const group = tabGroup(tab)
    return !!group && !group.expanded
  }

  function toggleTabGroup(tab: IdeTab) {
    const state = featureNavigation.state?.()
    const group = state?.groupForTab(tab.id)
    if (!state || !group) return
    featureNavigation.setOpen(tab, false)
    state.toggleExpanded(group.id)
    void whenSettled(() => {
      const selected = tablistEl[0]()?.querySelector<HTMLElement>(
        '[role="tab"][aria-selected="true"]'
      )
      selected?.focus({ preventScroll: true })
      scrollActiveTabIntoView()
    })
  }

  function tabGroupDirty(ids: readonly string[]): boolean {
    return ids.some(id => props.tabHost.readDirty(id))
  }

  function tabIndex(tab: IdeTab): number {
    return groupTabs().findIndex(item => item.id === tab.id)
  }

  function scrollActiveTabIntoView() {
    void whenSettled(() => {
      const list = tablistEl[0]()
      const active = list?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]')
      if (!list || !active) return

      const tabStart =
        active.getBoundingClientRect().left - list.getBoundingClientRect().left + list.scrollLeft
      const tabEnd = tabStart + active.getBoundingClientRect().width
      const viewStart = list.scrollLeft
      const viewEnd = viewStart + list.clientWidth

      if (tabStart < viewStart) {
        list.scrollTo({ left: tabStart, behavior: 'smooth' })
      } else if (tabEnd > viewEnd) {
        list.scrollTo({ left: tabEnd - list.clientWidth, behavior: 'smooth' })
      }
    })
  }

  const activeTab = createMemo(() => {
    const id = props.group.activeTabId
    if (!id) {
      return null
    }
    return props.tabs.find(tab => tab.id === id) ?? null
  })

  const { session: activeSession } = useTabSession(
    () => activeTab(),
    () => props.tabHost,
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

  function fileIcon(path: string): { icon: string; color?: string } {
    const resolved = props.resolveFileIcon?.(path)
    if (resolved?.icon) return resolved
    const name = path.toLowerCase()
    if (name.endsWith('.json') || name.endsWith('.jsonc')) return { icon: 'i-lucide-braces' }
    if (/\.(?:ts|js|mjs|cjs)$/.test(name)) return { icon: 'i-lucide-file-code' }
    if (name.endsWith('.molang') || name.endsWith('.lang')) return { icon: 'i-lucide-file-type' }
    return { icon: 'i-lucide-file' }
  }

  /** Icon binding for a tab's leading glyph (file type or editor kind). */
  function tabIcon(tab: IdeTab) {
    if (tab.readonly || isReadonlyResourcePath(tab.path))
      return { name: 'i-lucide-lock-keyhole', class: 'size-3.5' }
    if (featureNavigation.available(tab)) {
      const appearance = featureNavigation.appearance(tab) ?? fileIcon(featureNavigation.path(tab))
      return {
        name: appearance.icon,
        class: 'size-3.5',
        style: appearance.color ? { color: appearance.color } : undefined
      }
    }
    const kind = tab.presentation ?? EDITOR_TAB_KIND_ICONS[tab.kind] ?? { icon: 'i-lucide-file' }
    return { name: kind.icon, class: kind.primary ? 'size-3.5 text-primary' : 'size-3.5' }
  }

  function tabLabel(tab: IdeTab) {
    const group = tabGroup(tab)
    if (group && !group.expanded) return group.label
    // The kind renders as its own quiet tag (see tabKind), so the file name leads.
    const prefix = tabKind(tab)
    return prefix ? tab.title.slice(prefix.length + 3) : tab.title
  }

  function tabKind(tab: IdeTab): string | undefined {
    const group = tabGroup(tab)
    const prefix = tab.presentation?.titlePrefix ?? EDITOR_TAB_KIND_TAGS[tab.kind]
    return (!group || group.expanded) && prefix && tab.title.startsWith(`${prefix} · `)
      ? prefix
      : undefined
  }

  function tabBackIcon(tab: IdeTab) {
    const group = tabGroup(tab)
    if (!group || group.expanded) return null
    const other = group.recentTabIds.find(id => id !== tab.id)
    const member = other ? props.tabs.find(item => item.id === other) : undefined
    return member ? tabIcon(member) : null
  }

  function tabDirty(tab: IdeTab): boolean {
    if (!isEditableTab(tab)) return false
    const group = tabGroup(tab)
    return (group && !group.expanded ? group.tabIds : [tab.id]).some(id =>
      props.tabHost.readDirty(id)
    )
  }

  function tabDocumentId(tab: IdeTab): string {
    const document = [...props.documentsById.values()].find(entry =>
      entry.isSameDocument(tabPath(tab))
    )
    if (document) return document.id
    return isSourceDocumentTab(tab) ? tab.documentId : ''
  }

  function tabPath(tab: IdeTab): string {
    return featureNavigation.path(tab)
  }

  const localActionGroups = createMemo<EditorActionGroup[]>(() => {
    void actionStateRevision[0]()
    const session = activeSession[0]()
    const tab = activeTab()
    if (!session || !tab) return []
    const state = session.definition.actionAdapter.getState(session.viewState, session)
    const groups = session.definition.actionAdapter.createGroups(
      {
        session,
        activeTab: tab,
        pane: paneRef[0](),
        onOpenSource: path => emit('open-path', { path, preview: false }),
        onOpenWith: request => emit('open-with', request),
        onReloadPreview: () => {
          if (ownsPreviewSession(tab, props.tabHost, session))
            void reloadActivePreviewPanel(tab.kind, tab.id)
        }
      },
      state
    )
    groups.unshift(
      ...externalImportGroups(tab.path, props.tabHost.services.importExternalFile, cause =>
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
    const session = activeSession[0]()
    return session?.definition.toolbarControls?.(session, paneRef[0]()) ?? []
  })

  function footerHintApiFor(tabId: string): FooterHintApi {
    const existing = footerHintApis.get(tabId)
    if (existing) return existing
    const api = createFooterHintApi(() => {
      if (
        (props.currentGroup ? props.currentGroup() : untrack(() => props.group))?.activeTabId ===
        tabId
      ) {
        emit('footer-hints-change', api.get())
      }
    })
    footerHintApis.set(tabId, api)
    return api
  }

  /** Editors that declare `controls` surface them in the controls dialog while their tab is active. */
  createEffect(
    () => ({ controls: activeSession[0]()?.definition.controls, tabId: activeTab()?.id }),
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
      let departed = false
      emit('footer-hints-change', hints)
      scrollActiveTabIntoView()
      if (tabId && tabId !== previous?.tabId && focused && !props.preservesFocus?.()) {
        void whenSettled(() => {
          const group = props.currentGroup ? props.currentGroup() : untrack(() => props.group)
          const ownsFocus = props.isFocusedGroup?.() ?? untrack(() => props.focused)
          if (!departed && group?.activeTabId === tabId && ownsFocus) paneRef[0]()?.focusEditor?.()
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
    const session = sessionId ? props.tabHost.get(sessionId) : activeSession[0]()
    if (!session) return
    switch (event.type) {
      case 'state-change':
        if (session.updateViewState)
          session.updateViewState(draft =>
            session.definition.actionAdapter.writeState(draft, event.state)
          )
        else session.definition.actionAdapter.writeState(session.viewState, event.state)
        actionStateRevision[1](previous => previous + 1)
        return
      case 'open-path':
        emit('open-path', { path: event.path, preview: event.preview })
        return
      case 'open-source':
        emit('open-source', event.path)
        return
      case 'open-with':
        emit('open-with', {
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
  function ownsPreviewSession(
    tab: IdeTab,
    host: TabHost,
    session: NonNullable<ReturnType<TabHost['get']>>
  ): boolean {
    return (
      props.tabHost === host &&
      currentTabCommand() === tab &&
      host.get(tab.id, tab) === session &&
      (props.isCurrentTab?.(tab, host) ?? true)
    )
  }

  function reloadPreviewForTab(tab: IdeTab) {
    if (tab.id !== props.group.activeTabId) {
      emit('focus')
      emit('select', tab.id)
    }
    void reloadActivePreviewPanel(tab.kind, tab.id)
  }

  async function reloadActivePreviewPanel(kind: IdeTab['kind'], tabId: string) {
    const tab = currentTabCommand(),
      host = props.tabHost
    const owner = tab ? host.get(tab.id, tab) : null
    if (
      !tab ||
      !owner ||
      owner.tab.id !== tabId ||
      owner.tab.kind !== kind ||
      !owner.tab.lifecycle?.reloadable
    )
      return
    for (let attempt = 0; attempt < 40; attempt++) {
      if (!ownsPreviewSession(tab, host, owner)) return
      const panel = paneRef[0]()
      if (panel) {
        await panel.reload?.()
        return
      }
      await new Promise(resolve => setTimeout(resolve, 25))
    }
  }

  function tabClosePayload(tab: IdeTab) {
    return {
      tabId: tab.id,
      path: tabPath(tab),
      dirty: tabDirty(tab),
      documentId: tabDocumentId(tab)
    }
  }

  function contextTab(context?: ActionContext): IdeTab | null {
    const target = context?.target
    return groupTabs().find(tab => tab === target) ?? null
  }

  function tabMenuItems(tab: IdeTab, forGroup = false): IdeMenuSections {
    const record = forGroup ? tabGroup(tab) : null
    if (record) {
      const members = new Set(record.tabIds)
      const rightEdge = Math.max(
        ...groupTabs().map((item, index) => (members.has(item.id) ? index : -1))
      )
      const close = (items: IdeTab[]) => emit('request-close-many', items.map(tabClosePayload))
      const groupActions: IdeAction[] = [
        {
          id: 'group.toggle',
          title: record.expanded ? 'Collapse Tab Group' : 'Expand Tab Group',
          icon: record.expanded ? 'i-lucide-chevrons-right-left' : 'i-lucide-chevrons-left-right',
          run: () => toggleTabGroup(tab)
        }
      ]
      if (record.featureKey === null)
        groupActions.push({
          id: 'group.rename',
          title: 'Rename Tab Group…',
          icon: 'i-lucide-text-cursor-input',
          run: () => {
            renameGroup[1](() => ({ id: record.id, name: record.label }))
          }
        })
      if (savedGroups) {
        groupActions.push({
          id: 'group.save',
          title: 'Save Tab Group',
          icon: 'i-lucide-bookmark-plus',
          disabled:
            !!record.savedGroupId &&
            (savedGroups.syncMode() !== 'manual' || savedGroups.isSyncing(record.savedGroupId)),
          run: () => saveTabGroup(record.id)
        })
      }
      return menuSectionsFromActions(
        [
          {
            id: 'group-close',
            actions: [
              {
                id: 'group.close',
                title: 'Close Tab Group',
                icon: 'i-lucide-x',
                run: () => close(props.tabs.filter(item => members.has(item.id)))
              },
              {
                id: 'group.closeRight',
                title: 'Close to the Right',
                icon: 'i-lucide-arrow-right-to-line',
                disabled: rightEdge >= groupTabs().length - 1,
                run: () => close(groupTabs().slice(rightEdge + 1))
              },
              {
                id: 'group.closeOthers',
                title: 'Close Other Tabs',
                icon: 'i-lucide-copy-x',
                disabled: groupTabs().every(item => members.has(item.id)),
                run: () => close(groupTabs().filter(item => !members.has(item.id)))
              },
              {
                id: 'group.closeAll',
                title: 'Close All Tabs',
                icon: 'i-lucide-list-x',
                run: () => close(groupTabs())
              }
            ]
          },
          { id: 'group-layout', actions: groupActions },
          ...(tabPath(tab)
            ? [
                {
                  id: 'group-location',
                  actions: [
                    {
                      id: 'group.revealInExplorer',
                      title: 'Reveal in Project Explorer',
                      icon: 'i-lucide-folder-search',
                      run: () => emit('reveal-path', tabPath(tab))
                    }
                  ]
                }
              ]
            : [])
        ],
        groupActionContext()
      )
    }
    const tabIndex = groupTabs().findIndex(candidate => candidate.id === tab.id)
    const tabsToRight = tabIndex >= 0 ? groupTabs().slice(tabIndex + 1) : []
    const groups: IdeActionGroup[] = [
      {
        id: 'tab-close',
        actions: [
          {
            id: 'tab.close',
            title: forGroup ? 'Close Tab Group' : 'Close',
            icon: 'i-lucide-x',
            run: context => {
              const target = contextTab(context)
              if (target) {
                if (forGroup)
                  emit(
                    'request-close-many',
                    props.tabs
                      .filter(item => tabGroup(target)?.tabIds.includes(item.id))
                      .map(tabClosePayload)
                  )
                else requestClose(target)
              }
            }
          },
          {
            id: 'tab.closeToRight',
            title: 'Close to the Right',
            icon: 'i-lucide-arrow-right-to-line',
            disabled: tabsToRight.length === 0,
            run: context => {
              const target = contextTab(context)
              if (!target) return
              const index = groupTabs().findIndex(candidate => candidate.id === target.id)
              emit(
                'request-close-many',
                (index < 0 ? [] : groupTabs().slice(index + 1)).map(tabClosePayload)
              )
            }
          },
          {
            id: 'tab.closeOthers',
            title: 'Close Others',
            icon: 'i-lucide-copy-x',
            disabled: groupTabs().length < 2,
            run: context => {
              const target = contextTab(context)
              if (!target) return
              emit(
                'request-close-many',
                groupTabs()
                  .filter(candidate => candidate.id !== target.id)
                  .map(tabClosePayload)
              )
            }
          },
          {
            id: 'tab.closeAll',
            title: 'Close All',
            icon: 'i-lucide-list-x',
            run: () => emit('request-close-many', groupTabs().map(tabClosePayload))
          }
        ]
      }
    ]

    const canSplitTab = props.canSplitTab?.(tab.id) ?? props.canSplit
    if (tab.lifecycle?.reloadable) {
      groups.push({
        id: 'tab-state',
        actions: [
          {
            id: 'tab.pin',
            title: tab.preview ? 'Pin' : 'Unpin',
            icon: tab.preview ? 'i-lucide-pin' : 'i-lucide-pin-off',
            run: context => {
              const target = contextTab(context)
              if (!target) return
              if (target.preview) emit('pin', target.id)
              else emit('unpin', target.id)
            }
          },
          {
            id: 'tab.reloadPreview',
            title: 'Reload Preview',
            icon: 'i-lucide-rotate-cw',
            run: context => {
              const target = contextTab(context)
              if (target) reloadPreviewForTab(target)
            }
          }
        ]
      })
    } else {
      groups.push({
        id: 'tab-state',
        actions: [
          {
            id: 'tab.pin',
            title: tab.preview ? 'Pin' : 'Unpin',
            icon: tab.preview ? 'i-lucide-pin' : 'i-lucide-pin-off',
            run: context => {
              const target = contextTab(context)
              if (!target) return
              if (target.preview) emit('pin', target.id)
              else emit('unpin', target.id)
            }
          }
        ]
      })
    }

    const layoutActions: IdeAction[] = []
    const group = tabGroup(tab)
    if (group && group.tabIds.length > 1) {
      if (group.featureKey === null)
        layoutActions.push({
          id: 'tab.renameGroup',
          title: 'Rename Tab Group…',
          icon: 'i-lucide-text-cursor-input',
          run: () => {
            renameGroup[1](() => ({ id: group.id, name: group.label }))
          }
        })
      if (savedGroups)
        layoutActions.push({
          id: 'tab.saveGroup',
          title: 'Save Tab Group',
          icon: 'i-lucide-bookmark-plus',
          disabled:
            !!group.savedGroupId &&
            (savedGroups.syncMode() !== 'manual' || savedGroups.isSyncing(group.savedGroupId)),
          run: () => saveTabGroup(group.id)
        })
      layoutActions.push({
        id: 'tab.toggleGroup',
        title: group.expanded ? 'Collapse Tab Group' : 'Expand Tab Group',
        icon: group.expanded ? 'i-lucide-chevrons-right-left' : 'i-lucide-chevrons-left-right',
        run: context => {
          const target = contextTab(context)
          if (target) toggleTabGroup(target)
        }
      })
    }
    if (featureNavigation.members(tab).length > 1) {
      layoutActions.push({
        id: 'tab.detachFeatureFile',
        title: 'Open in Separate Tab',
        icon: 'i-lucide-ungroup',
        run: context => {
          const target = contextTab(context)
          if (target) featureNavigation.state?.().detach(target.id)
        }
      })
    }
    if (layoutActions.length) {
      groups.find(group => group.id === 'tab-state')!.actions.push(...layoutActions)
      layoutActions.length = 0
    }
    if (canSplitTab) {
      layoutActions.push(
        {
          id: 'tab.splitLeft',
          title: 'Split Left',
          icon: 'i-lucide-panel-left',
          run: context => {
            const target = contextTab(context)
            if (target) emit('split-tab', { tabId: target.id, side: 'before' })
          }
        },
        {
          id: 'tab.splitRight',
          title: 'Split Right',
          icon: 'i-lucide-panel-right',
          run: context => {
            const target = contextTab(context)
            if (target) emit('split-tab', { tabId: target.id, side: 'after' })
          }
        }
      )
    }
    if (tabIndex >= 0 && groupTabs().length > 1)
      layoutActions.push(
        {
          id: 'tab.moveLeft',
          title: 'Move Left',
          icon: 'i-lucide-arrow-left',
          disabled: tabIndex === 0,
          run: context => {
            const target = contextTab(context)
            if (target) moveTabBy(target, -1)
          }
        },
        {
          id: 'tab.moveRight',
          title: 'Move Right',
          icon: 'i-lucide-arrow-right',
          disabled: tabIndex === groupTabs().length - 1,
          run: context => {
            const target = contextTab(context)
            if (target) moveTabBy(target, 1)
          }
        }
      )
    if (props.otherGroups.length > 0) {
      layoutActions.push(
        ...props.otherGroups.map(groupOption => ({
          id: `tab.moveTo.${groupOption.id}`,
          title: `Move to ${groupOption.label}`,
          icon: 'i-lucide-square-arrow-right',
          run: (context: ActionContext | undefined) => {
            const target = contextTab(context)
            if (target) emit('move-tab', { tabId: target.id, toGroupId: groupOption.id })
          }
        }))
      )
    }
    if (layoutActions.length > 0) {
      groups.push({ id: 'tab-layout', actions: layoutActions })
    }
    if (tabPath(tab)) {
      groups.push({
        id: 'tab-location',
        actions: [
          {
            id: 'tab.revealInExplorer',
            title: 'Reveal in Project Explorer',
            icon: 'i-lucide-folder-search',
            run: context => {
              const target = contextTab(context)
              if (target) emit('reveal-path', tabPath(target))
            }
          }
        ]
      })
    }

    return menuSectionsFromActions(groups, {
      hasProject: true,
      dirtyCount: groupTabs().filter(candidate => tabDirty(candidate)).length,
      editorFocused: props.focused,
      editorGroupId: props.group.id,
      target: tab
    })
  }

  createEffect(
    () => groupTabs(),
    (_nativeNext, _nativePrevious) => {
      scrollActiveTabIntoView()
    }
  )

  onCleanup(() => {
    footerHintApis.clear()
  })

  const paneActions = createMemo<EditorPaneActionBridge>(() => {
    const session = activeSession[0](),
      tab = activeTab()
    return {
      state: session ? session.definition.actionAdapter.getState(session.viewState, session) : null,
      actionGroups: localActionGroups(),
      footerHints: tab ? footerHintApiFor(tab.id) : null,
      emit: handlePaneEvent
    }
  })

  const paneServices = createMemo(() => ({
    readonly:
      props.readonly ||
      activeTab()?.readonly === true ||
      isReadonlyResourcePath(activeTab()?.path ?? ''),
    colorMode: props.colorMode,
    theme: props.theme,
    lspClient: props.lspClient,
    lspConnection: props.lspConnection,
    lspWorkspace: props.lspWorkspace,
    parseJsonc: props.parseJsonc,
    lspUri: activeLspUri(),
    fontSize: props.fontSize,
    tabSize: props.tabSize,
    indentSpaces: props.indentSpaces,
    onCursor: (payload: { line: number; column: number }) => emit('update:cursor', payload)
  }))

  function onSelectTab(tab: IdeTab) {
    emit('focus')
    emit('select', tab.id)
  }

  function onTabMouseDown(event: MouseEvent, _tab: IdeTab) {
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
      emit('pin', tab.id)
    }
  }

  function requestClose(tab: IdeTab) {
    emit('request-close', tabClosePayload(tab))
  }

  function onTabContextMenu(event: MouseEvent, tab: IdeTab) {
    event.preventDefault()
    event.stopPropagation()
    onSelectTab(tab)
    setTabMenuOpen(tab, true)
  }

  /** Moves a tab one place along its strip, as dropping it beside its neighbour would. */
  function moveTabBy(tab: IdeTab, delta: -1 | 1) {
    const list = groupTabs()
    const index = list.findIndex(entry => entry.id === tab.id)
    const neighbour = list[index + delta]
    if (index < 0 || !neighbour) return false
    emit('move-tab', {
      tabId: tab.id,
      toGroupId: props.group.id,
      targetTabGroupId: tabGroup(neighbour)?.id ?? null,
      index: delta < 0 ? index - 1 : index + 2
    })
    announce(`${tabLabel(tab)}, tab ${index + 1 + delta} of ${list.length}`)
    return true
  }

  function onTabKeydown(event: KeyboardEvent, index: number) {
    const list = groupTabs()
    if (list.length === 0) {
      return
    }
    if (event.altKey && (event.key === 'ArrowLeft' || event.key === 'ArrowRight')) {
      const tab = list[index]
      if (tab && moveTabBy(tab, event.key === 'ArrowLeft' ? -1 : 1)) event.preventDefault()
      return
    }
    if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) {
      event.preventDefault()
      const tab = list[index]
      if (tab) {
        onSelectTab(tab)
        setTabMenuOpen(tab, true)
      }
      return
    }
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

  /** A press on a tab drags it once it moves; dropping a preview tab pins it, as opening it would. */
  function startTabDrag(event: PointerEvent, tab: IdeTab) {
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey)
      return
    salpDrag.start(
      event,
      { kind: 'tab', tabId: tab.id, fromGroupId: props.group.id, path: tabPath(tab) },
      {
        source: event.currentTarget as HTMLElement,
        onEnd: dropped => {
          if (!dropped) return
          const dragged = groupTabs().find(entry => entry.id === tab.id)
          if (dragged?.preview) emit('pin', dragged.id)
        }
      }
    )
  }

  /** Where a drag over this group's pane would open. */
  const dropMode = createMemo(() => {
    const hover = salpDropHover[0]()
    if (!hover || hover.groupId !== props.group.id) {
      return null
    }
    return hover.mode
  })

  /** Highlighted drop area inside the pane while a tab or file hovers it. */
  const dropHint = createMemo(() => {
    switch (dropMode()) {
      case 'before':
        return { label: 'Split Left', icon: 'i-lucide-panel-left', areaClass: 'left-1.5 right-1/2' }
      case 'after':
        return {
          label: 'Split Right',
          icon: 'i-lucide-panel-right',
          areaClass: 'left-1/2 right-1.5'
        }
      case 'open':
        return { label: 'Open Here', icon: 'i-lucide-app-window', areaClass: 'left-1.5 right-1.5' }
      default:
        return null
    }
  })

  function clearTabGroupDrop() {
    tabGroupDropTarget?.classList.remove('salp-editor-tab--group-drop', 'salp-file-tab--group-drop')
    tabGroupDropTarget = null
  }

  function clearTabInsert() {
    setTabInsertIndex(null)
    clearTabGroupDrop()
  }

  type StripHint =
    | { kind: 'insert'; index: number; tabGroupId: string | null }
    | { kind: 'group'; targetTabId: string; el: HTMLElement }
    | { kind: 'open' }

  /**
   * Over a lone tab's middle half a dragged tab joins it in a new tab group; nearer an edge it goes
   * beside it. A tab already in a group only takes tabs beside it, which joins that group.
   */
  function stripHint(
    payload: SalpDragPayload,
    point: { x: number; el: Element }
  ): StripHint | undefined {
    if (payload.kind === 'explorer')
      return payload.entryKind === 'file' ? { kind: 'open' } : undefined
    const list = groupTabs()
    const el = point.el.closest<HTMLElement>('[data-tab-id]')
    const index = el ? list.findIndex(tab => tab.id === el.dataset.tabId) : -1
    const target = list[index]
    if (!el || !target) return { kind: 'insert', index: list.length, tabGroupId: null }
    const rect = el.getBoundingClientRect()
    const ratio = (point.x - rect.left) / Math.max(rect.width, 1)
    const group = tabGroup(target)
    if (!group && target.id !== payload.tabId && ratio > 0.25 && ratio < 0.75)
      return { kind: 'group', targetTabId: target.id, el }
    return { kind: 'insert', index: ratio < 0.5 ? index : index + 1, tabGroupId: group?.id ?? null }
  }

  function showStripHint(hint: StripHint) {
    clearTabGroupDrop()
    if (hint.kind !== 'group') {
      setTabInsertIndex(hint.kind === 'insert' ? hint.index : null)
      return
    }
    setTabInsertIndex(null)
    tabGroupDropTarget = hint.el
    hint.el.classList.add('salp-editor-tab--group-drop', 'salp-file-tab--group-drop')
  }

  /** Makes the tab strip take dragged tabs, to reorder or group them, and explorer files to open. */
  function bindTabStrip(el: HTMLElement) {
    return salpDrag.bindTarget(el, {
      over: (payload, point) => {
        const hint = stripHint(payload, point)
        if (hint) showStripHint(hint)
        return hint
      },
      leave: clearTabInsert,
      drop: (payload, hint: StripHint) => {
        clearTabInsert()
        if (payload.kind === 'explorer') {
          emit('focus')
          emit('open-path', { path: payload.path, preview: false, targetGroupId: props.group.id })
        } else if (hint.kind === 'group')
          emit('group-tab', { tabId: payload.tabId, targetTabId: hint.targetTabId })
        else if (hint.kind === 'insert')
          emit('move-tab', {
            tabId: payload.tabId,
            toGroupId: props.group.id,
            targetTabGroupId: hint.tabGroupId,
            index: hint.index
          })
      }
    })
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
    const action = id === 'work.undo' ? paneRef[0]()?.undo : paneRef[0]()?.redo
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
    if (id === 'work.undo') return !!paneRef[0]()?.canUndo?.()
    if (id === 'work.redo') return !!paneRef[0]()?.canRedo?.()
    if (!props.focused) return false
    const action = findAction(localActionGroups(), id)
    return !!action?.run && actionIsAvailable(action, groupActionContext())
  }

  const __exposed = {
    editorRef: paneRef,
    getEditor: () => paneRef[0](),
    openTabMenu,
    canOpenTabMenu,
    runTabCommand,
    canRunTabCommand,
    flush: () => paneRef[0]()?.flush?.(),
    hasPendingEdits: () => paneRef[0]()?.hasPendingEdits?.() ?? false,
    getActionGroups: () => localActionGroups(),
    runEditorAction,
    canRunEditorAction,
    canUndo: () => !!paneRef[0]()?.canUndo?.(),
    canRedo: () => !!paneRef[0]()?.canRedo?.(),
    selectAll: () => paneRef[0]()?.selectAll?.(),
    getHistoryController: (): HistoryController =>
      createHistoryController({
        canUndo: () => !!paneRef[0]()?.canUndo?.(),
        canRedo: () => !!paneRef[0]()?.canRedo?.(),
        undo: () => {
          runHistoryAction('work.undo')
        },
        redo: () => {
          runHistoryAction('work.redo')
        }
      }),
    getFooterHints,
    activeTab
  }

  return {
    __exposed,
    paneRef,
    headerMenuGroupId,
    renameGroup,
    submitGroupName,
    fileQuery,
    addFileItems,
    addFilesLoading,
    addFilesError,
    retryHeaderMenu,
    fileIcon,
    setTabMenuOpen,
    tabMenuMode,
    onTabGroupContextMenu,
    toolbarControls,
    tablistEl,
    tabInsertLineEl,
    groupTabs,
    tabSections,
    tabMorphId,
    tabGroup,
    tabGroupCollapsed,
    toggleTabGroup,
    tabGroupDirty,
    tabIndex,
    activeTab,
    tabIcon,
    tabBackIcon,
    featureNavigation,
    tabLabel,
    tabKind,
    tabDirty,
    tabDocumentId,
    tabPath,
    localActionGroups,
    tabMenuItems,
    paneActions,
    paneServices,
    onTabMouseDown,
    onTabClick,
    onPinTab,
    requestClose,
    onTabContextMenu,
    onTabKeydown,
    startTabDrag,
    bindTabStrip,
    dropHint
  }
}
