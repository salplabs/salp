import { createMemo } from '@solidjs/signals'
import type { MenuItem } from '@salplabs/ui'
import { createKeySet } from '@salplabs/ui/key-set'
import type { FeatureTabMenuMember } from '~/workbench/editor/featureTabMenuTypes'
import type { EditorGroupActions, EditorGroupInput } from '~/workbench/editor/groupInput'
import type { IdeTab } from '~/workbench/editor/ideTabs'
import type { TabLabels } from '~/workbench/editor/tabLabels'
import type { TabMenu } from '~/workbench/editor/tabMenu'
import { menuGroups } from '../../shell/menuItems'

/** The panel of a tab or a tab group: its connected files, and what can be done with it. */
export function createFeatureMenu(
  props: EditorGroupInput,
  labels: TabLabels,
  tabMenu: TabMenu,
  { selectTab }: Pick<EditorGroupActions, 'selectTab'>
) {
  const { featureNavigation: navigation } = labels
  const { store, tabHost } = props
  const groupId = props.group.id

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
  const actions = (target: IdeTab, header: boolean) => {
    const { id } = target
    const view = tabHost.identity(target)
    const group = labels.tabGroup(target)?.id
    return guarded(menuGroups(tabMenu.tabMenuItems(target, header)), () => {
      const now = store.getTab(id)
      return now &&
        store.getGroup(groupId)?.tabIds.includes(id) &&
        tabHost.identity(now) === view &&
        labels.tabGroup(now)?.id === group
        ? menuGroups(tabMenu.tabMenuItems(now, header))
        : undefined
    })
  }
  const membersOf = (anchor: IdeTab): FeatureTabMenuMember[] | undefined => {
    const record = labels.tabGroup(anchor)
    if (!record || record.featureKey !== null) return undefined
    return record.tabIds.flatMap(id => {
      const entry = store.getTab(id)
      if (!entry) return []
      const path = labels.tabPath(entry)
      const icon = labels.tabIcon(entry)
      const slash = path.lastIndexOf('/')
      return {
        tabId: id,
        path,
        label: entry.title,
        description: slash > 0 ? path.slice(0, slash) : path,
        icon: icon.name,
        color: icon.color,
        current: id === props.group.activeTabId,
        dirty: labels.tabDirty(entry),
        added: true
      }
    })
  }
  /** The menu that shows, or null. */
  const shown = createMemo(() => {
    const target = navigation.tab()
    if (!target) return null
    const header = !!tabMenu.headerMenuGroupId()
    const record = labels.tabGroup(target)
    const icon = labels.tabIcon(target)
    const mode: 'connected' | 'features' | 'add-files' = !header
      ? tabMenu.tabMenuMode(target)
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
        header || mode === 'add-files' ? (record?.label ?? target.title) : labels.tabLabel(target),
      path: labels.tabPath(target),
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
      fileItems: tabMenu.addFileItems(),
      /** Open members of a regular tab group, whatever the query is. */
      members: membersOf(target),
      query: tabMenu.fileQuery(),
      filesLoading: tabMenu.addFilesLoading(),
      filesError: tabMenu.addFilesError()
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
      const target = store.getTab(tabId)
      if (!target) return
      if (group) tabMenu.openGroupMenu(target)
      else tabMenu.setTabMenuOpen(target, true)
    },
    close() {
      const target = navigation.tab()
      if (target) navigation.setOpen(target, false)
    },
    retry() {
      const target = navigation.tab()
      if (target) tabMenu.retryHeaderMenu(target)
    },
    setQuery: (query: string) => void tabMenu.setFileQuery(() => query),
    icon: labels.fileIcon,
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
