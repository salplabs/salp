import { createMemo } from '@solidjs/signals'
import type { MenuItem } from '@salplabs/ui'
import { createKeySet } from '@salplabs/ui/key-set'
import type {
  SalpEditorGroupInput,
  useSalpEditorGroup
} from '../../../app/workbench/editor/useSalpEditorGroup'
import type { FeatureTabMenuMember } from '../../../app/workbench/editor/featureTabMenuTypes'
import { menuGroups } from '../../shell/menuItems'

type Tab = SalpEditorGroupInput['tabs'][number]

/** The panel of a tab or a tab group: its connected files, and what can be done with it. */
export function createFeatureMenu(
  props: SalpEditorGroupInput,
  api: ReturnType<typeof useSalpEditorGroup>,
  tab: (id: string) => Tab | undefined,
  /** Selects a tab as the owner wants it, for example without taking the focus. */
  selectTab: (select: () => void) => void
) {
  const { featureNavigation: navigation } = api

  /**
   * The menu closes before its command runs, and the tab may have changed by then. So a command
   * is looked up again, and does nothing once the menu would not offer it anymore.
   */
  const guarded = (
    groups: NonNullable<MenuItem['children']>,
    current: () => MenuItem['children']
  ): MenuItem[][] =>
    groups.map(group =>
      group.map(item => {
        const itemNow = () =>
          current()
            ?.flat()
            .find(entry => entry.id === item.id && entry.label === item.label && !entry.disabled)
        return {
          ...item,
          children: item.children && guarded(item.children, () => itemNow()?.children),
          onSelect: () => itemNow()?.onSelect?.()
        }
      })
    )
  const actions = (target: Tab, header: boolean) => {
    const { id } = target
    const view = props.tabHost.identity(target)
    const group = api.tabGroup(target)?.id
    return guarded(menuGroups(api.tabMenuItems(target, header)), () => {
      const now = tab(id)
      return now &&
        (props.groupNow?.() ?? props.group).tabIds.includes(id) &&
        props.tabHost.identity(now) === view &&
        api.tabGroup(now)?.id === group
        ? menuGroups(api.tabMenuItems(now, header))
        : undefined
    })
  }
  const membersOf = (anchor: Tab): FeatureTabMenuMember[] | undefined => {
    const record = api.tabGroup(anchor)
    if (!record || record.featureKey !== null) return undefined
    return record.tabIds.flatMap(id => {
      const entry = tab(id)
      if (!entry) return []
      const path = api.tabPath(entry)
      const icon = api.tabIcon(entry)
      const slash = path.lastIndexOf('/')
      return {
        tabId: id,
        path,
        label: entry.title,
        description: slash > 0 ? path.slice(0, slash) : path,
        icon: icon.name,
        color: icon.color,
        current: id === props.group.activeTabId,
        dirty: api.tabDirty(entry),
        added: true
      }
    })
  }
  /** The menu that shows, or null. */
  const shown = createMemo(() => {
    const target = navigation.tab()
    if (!target) return null
    const header = !!api.headerMenuGroupId()
    const record = api.tabGroup(target)
    const icon = api.tabIcon(target)
    const mode: 'connected' | 'features' | 'add-files' = !header
      ? api.tabMenuMode(target)
      : record?.featureKey
        ? 'features'
        : 'add-files'
    return {
      open: navigation.openTabId() === target.id,
      tabId: target.id,
      /** It is about the group of the tab. */
      group: header,
      // A regular group's panel is about the group, whichever member opened it.
      title:
        header || mode === 'add-files' ? (record?.label ?? target.title) : api.tabLabel(target),
      path: api.tabPath(target),
      icon: icon.name,
      color: icon.color,
      mode,
      groups: navigation.groups(),
      selectedGroupId: navigation.selectedGroupId(),
      sections: navigation.sections(),
      actions: actions(target, header),
      loading: navigation.loading(),
      error: navigation.error(),
      status: navigation.status(),
      fileItems: api.addFileItems(),
      /** Open members of a regular tab group, whatever the query is. */
      members: membersOf(target),
      query: api.fileQuery(),
      filesLoading: api.addFilesLoading(),
      filesError: api.addFilesError()
    }
  })
  const subjectKey = (tabId: string, group: boolean) => `${group ? 'group' : 'tab'}:${tabId}`
  const subject = createKeySet(() => {
    const menu = shown()
    return menu ? [subjectKey(menu.tabId, menu.group)] : []
  })
  return {
    shown,
    /** The menu while it is about this tab or its group. Only the one it is about follows it. */
    shownFor: (tabId: string, group = false) =>
      subject[subjectKey(tabId, group)] ? shown() : null,
    show(tabId: string, group = false) {
      const target = tab(tabId)
      if (!target) return
      if (group) api.openGroupMenu(target)
      else api.setTabMenuOpen(target, true)
    },
    close() {
      const target = navigation.tab()
      if (target) navigation.setOpen(target, false)
    },
    retry() {
      const target = navigation.tab()
      if (target) api.retryHeaderMenu(target)
    },
    setQuery: (query: string) => void api.setFileQuery(() => query),
    icon: api.fileIcon,
    editors: (file: FeatureTabMenuMember) => navigation.editors(file.path),
    chooseGroup: navigation.changeGroup,
    selectGroup: navigation.selectGroup,
    selectFile: (path: string, tabId?: string) =>
      selectTab(() => void navigation.selectFile(path, tabId)),
    addFile: (path: string, editor?: string) => void navigation.addFile(path, editor),
    focusFile: (path: string, tabId: string) => selectTab(() => navigation.focusFile(path, tabId)),
    /** Moves one member out of its group into its own tab, like "Open in Separate Tab". */
    detachFile: (tabId: string) => void navigation.state?.().detach(tabId)
  }
}
export type FeatureMenu = ReturnType<typeof createFeatureMenu>
export type FeatureMenuContent = NonNullable<ReturnType<FeatureMenu['shown']>>
