import {
  createEffect,
  createMemo,
  createSignal,
  getContext,
  mapArray,
  onCleanup
} from '@solidjs/signals'
import type { AgentStatusTone, MenuItem } from '@salpland/ui'
import type {
  SalpEditorGroupInput,
  useSalpEditorGroup
} from '../../../app/workbench/editor/useSalpEditorGroup'
import type { CodeEditorSnapshot } from '../../../app/workbench/codeEditor/types'
import { ideContributions } from '~/workbench/editor/ideCompositionStore'
import type { IdeFeatureCatalog } from '~/workbench/editor/ideFeatureCatalog'
import { AgentControllerKey } from '~/workbench/agent/useAgentSidebar'
import type { NativePane } from '../../editor/nativePane'
import { THREAD_TONES } from '../../agent/threadTone'
import { createFeatureMenu, type FeatureMenu } from './featureMenu'

type Tab = SalpEditorGroupInput['tabs'][number]

export type EditorGroupElements = {
  tabs: HTMLElement
  insertLine: HTMLElement
  content: HTMLElement
  pane: HTMLDivElement
}
/** The text editor that shows, as its surroundings need it. */
export type EditorCode = CodeEditorSnapshot & {
  menu(): MenuItem[][]
  /** Where the caret is, or how much is selected. */
  detail(): string | undefined
}
/** What the pane of a group borrows from it. */
export type EditorPaneBinding = {
  elements(): EditorGroupElements | null
  showPane(pane: NativePane | null): void
  showCode(code: EditorCode | null): void
}

/** An editor group as it shows: its tabs, its action bar and its pane. */
export function createEditorGroup(
  props: SalpEditorGroupInput,
  api: ReturnType<typeof useSalpEditorGroup>,
  actions: { focus(): void; split(): void; selectTab(select: () => void): void }
) {
  const tab = (id: string) => (props.currentTabs?.() ?? props.tabs).find(entry => entry.id === id)
  /** A command for the tab with an id, as long as the tab is there. */
  const onTab =
    <Args extends unknown[]>(run: (tab: Tab, ...args: Args) => unknown) =>
    (id: string, ...args: Args) => {
      const target = tab(id)
      if (target) run(target, ...args)
    }

  const agent = getContext(AgentControllerKey)
  /** Status of the threads open here. A running thread changes all the time, its status rarely. */
  const threadStatuses = createMemo(
    () => {
      const open = props.tabs.flatMap(entry => (entry.kind === 'agent' ? [entry.threadId] : []))
      const statuses = agent && open.length ? agent.read().statuses : {}
      return new Map(open.map(id => [id, statuses[id] ?? null]))
    },
    {
      equals: (before, next) =>
        before?.size === next.size &&
        [...next].every(([id, status]) => before.get(id)?.kind === status?.kind)
    }
  )
  /** Lives as long as its tab is in the strip, so a change reaches only what shows it. */
  const createTab = (entry: () => Tab, id: string) => {
    const icon = createMemo(() => api.tabIcon(entry()))
    const record = createMemo(() => api.tabGroup(entry()))
    return {
      id,
      label: () => api.tabLabel(entry()),
      kind: () => api.tabKind(entry()),
      title: () => entry().title,
      path: () => api.tabPath(entry()),
      icon: () => icon().name,
      color: () => icon().style?.color,
      backIcon: () => api.tabBackIcon(entry())?.name,
      preview: () => !!entry().preview,
      dirty: () => api.tabDirty(entry()),
      saving: () => props.isSaving(api.tabDocumentId(entry())),
      /** What an agent thread needs. */
      status: createMemo<{ label: string; tone: AgentStatusTone; busy: boolean } | null>(
        () => {
          const tab = entry()
          const status = tab.kind === 'agent' && threadStatuses().get(tab.threadId)
          return status
            ? {
                label: status.label,
                tone: THREAD_TONES[status.kind],
                busy: status.kind === 'working'
              }
            : null
        },
        { equals: (before, next) => before?.label === next?.label && before?.tone === next?.tone }
      ),
      selected: () => props.group.activeTabId === id,
      menu: () => api.featureNavigation.available(entry()) || !!record(),
      collapsed: () => record()?.expanded === false,
      count: () => record()?.tabIds.length ?? 1
    }
  }
  const sections = mapArray(
    () => api.tabSections(),
    section => {
      const tabs = mapArray(
        () => section().tabs,
        entry => createTab(entry, entry().id),
        { keyed: tab => tab.id }
      )
      const grouped = createMemo(() => !!section().group)
      // Read only while the section is a group.
      const record = () => section().group!
      const group = {
        id: () => record().id,
        label: () => record().label,
        expanded: () => record().expanded,
        count: () => record().tabIds.length,
        dirty: () => api.tabGroupDirty(record().tabIds),
        color: () => tabs()[0]?.color()
      }
      return { id: section().key, group: () => (grouped() ? group : null), tabs }
    },
    { keyed: section => section.key }
  )

  const registrations = createMemo(() => {
    props.tabHost.definitionRevision()
    return (
      (props.tabHost.definitionRegistry as Partial<IdeFeatureCatalog> | null)?.nativeEditors ??
      ideContributions().nativeEditors
    )
  })
  const [registered, setRegistered] = createSignal(0)
  createEffect(registrations, current => current.subscribe(() => setRegistered(count => count + 1)))

  const [elements, setElements] = createSignal<EditorGroupElements | null>(null)
  createEffect(elements, elements => {
    if (!elements) return
    api.tablistEl[1](() => elements.tabs)
    api.tabInsertLineEl[1](() => elements.insertLine)
    const unbind = api.bindTabStrip(
      elements.tabs.closest<HTMLElement>('[data-salp-tab-strip]') ?? elements.tabs
    )
    return () => {
      unbind()
      api.tablistEl[1](() => null)
      api.tabInsertLineEl[1](() => null)
    }
  })
  const [pane, showPane] = createSignal<NativePane | null>(null, { ownedWrite: true })
  const [code, showCode] = createSignal<EditorCode | null>(null, { ownedWrite: true })
  onCleanup(() => {
    showPane(null)
    showCode(null)
  })
  const binding: EditorPaneBinding = {
    elements,
    showPane: value => void showPane(value),
    showCode: value => void showCode(value)
  }

  return {
    id: props.group.id,
    binding,
    activeTabId: () => props.group.activeTabId,
    focused: () => props.focused,
    focus: actions.focus,
    canSplit: () => props.canSplit,
    split: actions.split,
    fontSize: () => props.fontSize,
    /** `restoring`: saved tabs shown while the workspace restore loads them. */
    kind: (): 'file' | 'feature' | 'unsupported' | 'empty' | 'restoring' => {
      registered()
      const current = api.activeTab()
      if (!current) return 'empty'
      if (current.kind === 'file') return 'file'
      return registrations().hasAdapter(current.kind) ? 'feature' : 'unsupported'
    },
    pane,
    code,
    renderer: (id: string) => {
      registered()
      return registrations().renderer(id)
    },
    /** Lends the group its elements until the returned function runs. */
    bind(next: EditorGroupElements) {
      setElements(() => next)
      return () => {
        setElements(current => (current === next ? null : current))
      }
    },
    dropHint: api.dropHint,

    sections,
    select: onTab(api.onSelectTab),
    pin: onTab(api.onPinTab),
    close: onTab(api.requestClose),
    toggleGroup: onTab(api.toggleTabGroup),
    onTabMouseDown: api.onTabMouseDown,
    onTabClick: onTab((tab, event: MouseEvent) => api.onTabClick(event, tab)),
    onTabKeyDown: onTab((tab, event: KeyboardEvent) => api.onTabKeydown(event, tab)),
    onTabPointerDown: onTab((tab, event: PointerEvent) => api.startTabDrag(event, tab)),
    renaming: api.renameGroup[0],
    rename: api.submitGroupName,
    cancelRename() {
      api.renameGroup[1](() => null)
    },
    /** Null while saved tabs are restored. */
    menu: createFeatureMenu(props, api, tab, actions.selectTab) as FeatureMenu | null,

    toolbar: api.localActionGroups,
    controls: api.toolbarControls,
    actionContext: api.actionContext
  }
}
export type EditorGroup = ReturnType<typeof createEditorGroup>
export type EditorSection = ReturnType<EditorGroup['sections']>[number]
export type EditorTab = ReturnType<EditorSection['tabs']>[number]

export type EditorWorkspace = {
  groups(): readonly EditorGroup[]
  widths(): readonly string[]
  minSplitPercent: number
  /** Every group's width in percent, in order; only a committed layout persists. */
  setLayout(layout: number[], commit?: boolean): void
  resetWidths(): void
}
