import {
  createEffect,
  createMemo,
  createProjection,
  createSignal,
  getContext,
  mapArray,
  onCleanup
} from '@solidjs/signals'
import type { MenuItem } from '@salplabs/ui'
import { createKeySet } from '@salplabs/ui/key-set'
import type {
  SalpEditorGroupInput,
  useSalpEditorGroup
} from '../../../app/workbench/editor/useSalpEditorGroup'
import type { TabGroupSection } from '../../../app/workbench/editor/tabGroups'
import type { CodeEditorSnapshot } from '../../../app/workbench/codeEditor/types'
import { shallowEqual } from '~/utils/shallowEqual'
import { ideContributions } from '~/workbench/editor/ideCompositionStore'
import type { IdeFeatureCatalog } from '~/workbench/editor/ideFeatureCatalog'
import { AgentControllerKey } from '~/workbench/agent/agentKey'
import type { NativePane } from '../../editor/nativePane'
import { THREAD_TONES } from '../../agent/threadTone'
import type { GroupBinding, GroupStudio } from './groupPanes'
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
  // All by id, so that a change reaches only the tabs that it is about.
  const published = createProjection<Record<string, Tab>>(
    draft => {
      const tabs = new Map(props.tabs.map(tab => [tab.id, tab]))
      for (const id in draft) if (!tabs.has(id)) delete draft[id]
      for (const [id, tab] of tabs) draft[id] = tab
    },
    {},
    { shallow: true }
  )
  const selected = createKeySet(() => {
    const { activeTabId } = props.group
    return activeTabId ? [activeTabId] : []
  })
  const tabsThat = (are: (tab: Tab) => boolean) =>
    createKeySet(() =>
      api
        .groupTabs()
        .filter(are)
        .map(tab => tab.id)
    )
  const dirty = tabsThat(api.tabDirty)
  const saving = tabsThat(tab => props.isSaving(api.tabDocumentId(tab)))
  /** Lives as long as its tab is in the strip, so a change reaches only what shows it. */
  const createTab = (current: () => Tab, id: string, record: () => TabGroupSection['group']) => {
    // The strip holds the tabs themselves, which change in place. What they say is published.
    const entry = createMemo(() => published[id] ?? current())
    const icon = createMemo(() => api.tabIcon(entry()), { equals: shallowEqual })
    return {
      id,
      label: () => api.tabLabel(entry()),
      kind: () => api.tabKind(entry()),
      title: () => entry().title,
      path: () => api.tabPath(entry()),
      icon: () => icon().name,
      color: () => icon().color,
      backIcon: () => api.tabBackIcon(entry())?.name,
      preview: () => !!entry().preview,
      dirty: () => !!dirty[id],
      saving: () => !!saving[id],
      /** What an agent thread needs. */
      status: createMemo(() => {
        const tab = entry()
        const status = tab.kind === 'agent' && agent?.()?.state.statuses[tab.threadId]
        return status
          ? {
              label: status.label,
              tone: THREAD_TONES[status.kind],
              busy: status.kind === 'working'
            }
          : null
      }),
      selected: () => !!selected[id],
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
        entry => createTab(entry, entry().id, () => section().group),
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
      return { id: section().id, group: () => (grouped() ? group : null), tabs }
    },
    { keyed: section => section.id }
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
  const [studios, showStudios] = createSignal<readonly GroupStudio[]>([], { ownedWrite: true })
  const [code, showCode] = createSignal<EditorCode | null>(null, { ownedWrite: true })
  onCleanup(() => {
    showPane(null)
    showStudios([])
    showCode(null)
  })
  const binding: GroupBinding = {
    elements,
    showPane: value => void showPane(value),
    showCode: value => void showCode(value),
    showStudios: value => void showStudios(value)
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
    /** What its active tab opens in, such as `file` or `agent`. */
    editor: () => api.activeTab()?.kind ?? null,
    pane,
    studios,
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
    /** Its tab still loads, so the place of the toolbar that was there stays. */
    keepsToolbar: () => {
      // A studio has its own pane, and that of the group is empty meanwhile.
      const studio = studios().find(studio => studio.isShown())
      const shown = studio ? studio.pane() : pane()
      return !!api.activeTab() && (!shown || shown.type === 'loading')
    },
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
