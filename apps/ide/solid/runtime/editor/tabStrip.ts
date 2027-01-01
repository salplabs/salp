import { createMemo, createProjection, getContext, mapArray, onCleanup } from '@solidjs/signals'
import { createKeySet } from '@salplabs/ui/key-set'
import { shallowEqual } from '~/utils/shallowEqual'
import { AgentControllerKey } from '~/workbench/agent/agentKey'
import type { EditorGroupActions, EditorGroupInput } from '~/workbench/editor/groupInput'
import type { IdeTab } from '~/workbench/editor/ideTabs'
import type { createTabDrag } from '~/workbench/editor/tabDrag'
import type { TabGroupSection } from '~/workbench/editor/tabGroups'
import type { TabLabels } from '~/workbench/editor/tabLabels'
import type { TabMenu } from '~/workbench/editor/tabMenu'
import { THREAD_TONES } from '../../agent/threadTone'

/** With a modifier key, a click on a tab is for the browser or for selecting several. */
const isPlainClick = (event: MouseEvent) =>
  event.button === 0 && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey

/** The tabs of a group as its strip shows them, and what happens when somebody uses one. */
export function createTabStrip(
  props: EditorGroupInput,
  labels: TabLabels,
  menu: TabMenu,
  drag: ReturnType<typeof createTabDrag>,
  actions: EditorGroupActions,
  toggleGroup: (tab: IdeTab) => void
) {
  const { groupTabs } = labels
  const agent = getContext(AgentControllerKey)
  // All by id, so that a change reaches only the tabs that it is about.
  const published = createProjection<Record<string, IdeTab>>(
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
  const tabsThat = (are: (tab: IdeTab) => boolean) =>
    createKeySet(() =>
      groupTabs()
        .filter(are)
        .map(tab => tab.id)
    )
  const dirty = tabsThat(labels.tabDirty)
  const saving = tabsThat(labels.tabSaving)
  /** Lives as long as its tab is in the strip, so a change reaches only what shows it. */
  const createTab = (current: () => IdeTab, id: string, record: () => TabGroupSection['group']) => {
    // The strip holds the tabs themselves, which change in place. What they say is published.
    const entry = createMemo(() => published[id] ?? current())
    const icon = createMemo(() => labels.tabIcon(entry()), { equals: shallowEqual })
    return {
      id,
      label: () => labels.tabLabel(entry()),
      kind: () => labels.tabKind(entry()),
      title: () => entry().title,
      path: () => labels.tabPath(entry()),
      icon: () => icon().name,
      color: () => icon().color,
      backIcon: () => labels.tabBackIcon(entry())?.name,
      preview: () => !!entry().preview,
      dirty: () => !!dirty[id],
      saving: () => !!saving[id],
      /** What an agent thread needs. */
      status: createMemo(() => {
        const tab = entry()
        const status = tab.kind === 'agent' && agent?.()?.states.statuses()[tab.threadId]
        return status
          ? {
              label: status.label,
              tone: THREAD_TONES[status.kind],
              busy: status.kind === 'working'
            }
          : null
      }),
      selected: () => !!selected[id],
      menu: () => labels.featureNavigation.available(entry()) || !!record(),
      collapsed: () => record()?.expanded === false,
      count: () => record()?.tabIds.length ?? 1
    }
  }
  const sections = mapArray(
    () => labels.tabSections(),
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
        dirty: () => labels.tabGroupDirty(record().tabIds),
        color: () => tabs()[0]?.color()
      }
      return { id: section().id, group: () => (grouped() ? group : null), tabs }
    },
    { keyed: section => section.id }
  )

  const activeElement = () =>
    drag.tabList()?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]')
  let scrollFrame = 0
  /** Measures once in the next frame, so a tab change lays the page out only for that frame. */
  function scrollToActive() {
    scrollFrame ||= requestAnimationFrame(() => {
      scrollFrame = 0
      const list = drag.tabList()
      const active = activeElement()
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

  const select = (tab: IdeTab) => actions.activateTab(tab.id)
  function onKeyDown(tab: IdeTab, event: KeyboardEvent) {
    if (event.altKey && (event.key === 'ArrowLeft' || event.key === 'ArrowRight')) {
      if (drag.moveTabBy(tab, event.key === 'ArrowLeft' ? -1 : 1)) event.preventDefault()
      return
    }
    if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) {
      event.preventDefault()
      select(tab)
      menu.setTabMenuOpen(tab, true)
      return
    }
    const list = groupTabs()
    const index = list.findIndex(item => item.id === tab.id)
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
    select(list[next]!)
  }
  /** A command for the tab with an ID, as long as the tab is there. */
  const onTab =
    <Args extends unknown[]>(run: (tab: IdeTab, ...args: Args) => unknown) =>
    (id: string, ...args: Args) => {
      const target = props.store.getTab(id)
      if (target) run(target, ...args)
    }

  return {
    scrollToActive,
    focusActive() {
      activeElement()?.focus({ preventScroll: true })
      scrollToActive()
    },
    /** What the component of the strip reads and calls. */
    view: {
      sections,
      select: onTab(select),
      pin: onTab(tab => {
        if (tab.preview) actions.pin(tab.id)
      }),
      close: onTab(menu.requestClose),
      toggleGroup: onTab(toggleGroup),
      onTabMouseDown(event: MouseEvent) {
        // Stop the group from taking focus before a drag starts.
        if (isPlainClick(event)) event.stopPropagation()
      },
      onTabClick: onTab((tab, event: MouseEvent) => {
        if (isPlainClick(event)) select(tab)
      }),
      onTabKeyDown: onTab(onKeyDown),
      onTabPointerDown: onTab((tab, event: PointerEvent) => drag.startTabDrag(event, tab)),
      renaming: menu.renameGroup,
      rename: menu.submitGroupName,
      cancelRename: menu.cancelRename
    }
  }
}
