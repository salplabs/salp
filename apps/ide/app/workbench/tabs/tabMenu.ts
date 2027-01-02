import { createMemo, createSignal, getContext, getOwner } from '@solidjs/signals'
import { useToast } from '~/shell/notifications/useToast'
import { menuSectionsFromActions, type AppMenuSections } from '~/shell/menus/contextMenu'
import type { ActionContext, AppAction, AppActionGroup } from '~/shell/actions/actions'
import { FeatureTabProjectKey } from './featureTabProject'
import { SavedTabGroupsKey } from './useSavedTabGroups'
import { normalizeDocumentPath } from '~/workbench/editor/documentIdentity'
import type { SerializedTabGroup } from './tabGroups'
import type { FeatureTabMenuMember } from '~/workbench/editor/featureTabMenuTypes'
import { createFileSearch } from '~/shell/commandBar/fileSearch'
import type { EditorTab } from './editorTabs'
import type { TabLabels } from './tabLabels'
import type { EditorGroupActions, EditorGroupInput } from '~/workbench/editor/groupInput'

export function createTabMenu(
  props: EditorGroupInput,
  labels: TabLabels,
  actions: EditorGroupActions,
  {
    groupActionContext,
    toggleTabGroup,
    reloadPreviewForTab,
    moveTabBy
  }: {
    groupActionContext: () => ActionContext
    toggleTabGroup: (tab: EditorTab) => void
    reloadPreviewForTab: (tab: EditorTab) => void
    moveTabBy: (tab: EditorTab, delta: -1 | 1) => boolean
  }
) {
  const { featureNavigation, groupTabs, tabGroup, tabPath, tabIcon } = labels
  const featureProject = getOwner() ? (getContext(FeatureTabProjectKey) ?? null) : null
  const savedGroups = getOwner() ? (getContext(SavedTabGroupsKey) ?? null) : null
  const toast = useToast()
  const [headerMenuGroupId, setHeaderMenuGroupId] = createSignal<string | null>(null)
  const [fileQuery, setFileQuery] = createSignal('')
  const [renameGroup, setRenameGroup] = createSignal<{ id: string; name: string } | null>(null)
  const fileIndex = createMemo(() => createFileSearch(featureProject?.files?.() ?? []), {
    lazy: true
  })
  const addFilesLoading = () => featureProject?.filesLoading?.() ?? false
  const addFilesError = () => featureProject?.filesError?.() ?? null
  function retryHeaderMenu(tab: EditorTab) {
    void featureNavigation.retry()
    if (!tabGroup(tab)?.featureKey) void featureProject?.refreshFiles?.()
  }
  function tabMenuMode(tab: EditorTab): 'connected' | 'add-files' {
    const record = tabGroup(tab)
    return record && record.featureKey === null ? 'add-files' : 'connected'
  }
  function setTabMenuOpen(tab: EditorTab, value: boolean) {
    const browseFeatures = tabMenuMode(tab) !== 'add-files'
    if (value) {
      setHeaderMenuGroupId(() => null)
      if (!browseFeatures) {
        setFileQuery(() => '')
        void featureProject?.refreshFiles?.()
      }
    }
    featureNavigation.setOpen(tab, value, browseFeatures)
  }
  function openGroupMenu(tab: EditorTab) {
    const record = tabGroup(tab)
    if (!record) return
    setHeaderMenuGroupId(() => record.id)
    setFileQuery(() => '')
    void featureNavigation.open(tab, !!record.featureKey)
    if (!record.featureKey) void featureProject?.refreshFiles?.()
  }
  async function submitGroupName(name: string) {
    const target = renameGroup()
    setRenameGroup(() => null)
    const state = featureNavigation.state?.()
    const record = target && state?.get(target.id)
    if (!state || !record || record.featureKey !== null) return
    const renamed = savedGroups
      ? await savedGroups.renameOpenGroup(record.id, name)
      : state.rename(record.id, name)
    if (!renamed && featureNavigation.state?.() === state && state.get(record.id) === record) {
      toast.add({
        title: 'Could not rename tab group',
        description: savedGroups?.error() ?? undefined,
        color: 'error'
      })
    }
  }
  /** False if the group is saved automatically or is being saved. */
  const needsManualSave = ({ savedGroupId }: SerializedTabGroup) =>
    !savedGroupId ||
    !savedGroups ||
    (savedGroups.syncMode() === 'manual' && !savedGroups.isSyncing(savedGroupId))
  async function saveTabGroup(id: string) {
    const state = featureNavigation.state?.()
    const record = state?.get(id)
    if (!savedGroups || (record && !needsManualSave(record))) return
    const again = !!record?.savedGroupId
    const saved = await (again ? savedGroups.syncOpenGroup(id) : savedGroups.save(id))
    // The group may have been closed or changed meanwhile.
    if (again && (featureNavigation.state?.() !== state || state?.get(id) !== record)) return
    toast.add(
      saved
        ? { title: 'Tab group saved', color: 'success' }
        : {
            title: 'Could not save tab group',
            description: savedGroups.error() ?? undefined,
            color: 'error'
          }
    )
  }
  const addFileItems = createMemo<FeatureTabMenuMember[]>(() => {
    const anchor = featureNavigation.tab()
    const record = anchor && tabGroup(anchor)
    if (
      !anchor ||
      !record ||
      (headerMenuGroupId() ? record.featureKey !== null : tabMenuMode(anchor) !== 'add-files')
    )
      return []
    const members = record.tabIds.flatMap(id => props.tabs.find(item => item.id === id) ?? [])
    const matches = new Set(
      createFileSearch(
        members.map(item => tabPath(item)),
        members.map(item => item.title)
      ).find(fileQuery())
    )
    const listed = new Set(members.map(item => normalizeDocumentPath(tabPath(item))))
    const retained = members.flatMap((item, index): FeatureTabMenuMember[] => {
      if (!matches.has(index)) return []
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
          color: icon.color,
          added: true,
          current: item.id === props.group.activeTabId,
          dirty: props.tabHost.isDirty(item.id)
        }
      ]
    })
    const localViews = featureNavigation.viewsByPath(members)
    const allViews = featureNavigation.viewsByPath(props.tabs.filter(featureNavigation.available))
    const projectFiles: FeatureTabMenuMember[] = []
    for (const index of fileIndex().find(fileQuery())) {
      const path = fileIndex().paths[index]!
      const normalized = normalizeDocumentPath(path)
      if (listed.has(normalized)) continue
      const retained = localViews.get(normalized)?.[0]
      const opened = retained ?? allViews.get(normalized)?.[0]
      const slash = path.lastIndexOf('/')
      projectFiles.push({
        path,
        label: path.slice(slash + 1),
        description: slash > 0 ? path.slice(0, slash) : undefined,
        openedTabId: opened?.id,
        openedTabLabel: opened ? (tabGroup(opened)?.label ?? opened.title) : undefined,
        tabId: retained?.id,
        added: !!retained,
        current:
          !!retained &&
          retained.id === props.group.activeTabId &&
          normalizeDocumentPath(tabPath(retained)) === normalized,
        dirty: featureProject?.isDirty(path)
      })
    }
    return [...retained, ...projectFiles]
  })
  function toggleGroup(tab: EditorTab, { expanded }: SerializedTabGroup): AppAction {
    return {
      id: 'group.toggle',
      title: expanded ? 'Collapse Tab Group' : 'Expand Tab Group',
      icon: expanded ? 'i-lucide-chevrons-right-left' : 'i-lucide-chevrons-left-right',
      run: () => toggleTabGroup(tab)
    }
  }

  function nameAndSaveGroup(record: SerializedTabGroup): AppAction[] {
    const items: AppAction[] = []
    if (record.featureKey === null)
      items.push({
        id: 'group.rename',
        title: 'Rename Tab Group…',
        icon: 'i-lucide-text-cursor-input',
        run: () => void setRenameGroup(() => ({ id: record.id, name: record.label }))
      })
    if (savedGroups)
      items.push({
        id: 'group.save',
        title: 'Save Tab Group',
        icon: 'i-lucide-bookmark-plus',
        disabled: !needsManualSave(record),
        run: () => saveTabGroup(record.id)
      })
    return items
  }

  /** The menu of a tab, or of its whole tab group, for the tabs that are open now. */
  function tabMenuItems(tab: EditorTab, forGroup = false): AppMenuSections {
    const record = tabGroup(tab)
    const group = forGroup ? record : null
    const shown = groupTabs()
    const index = shown.findIndex(item => item.id === tab.id)
    const own = new Set(group?.tabIds ?? [tab.id])
    const others = shown.filter(item => !own.has(item.id))
    const last = shown.findLastIndex(item => own.has(item.id))
    const toRight = last < 0 ? [] : shown.slice(last + 1)
    const close = (tabs: EditorTab[]) => actions.requestCloseMany(tabs.map(item => item.id))
    const sections: AppActionGroup[] = [
      {
        id: 'tab-close',
        actions: [
          {
            id: 'tab.close',
            title: group ? 'Close Tab Group' : 'Close',
            icon: 'i-lucide-x',
            run: () =>
              group ? close(props.tabs.filter(item => own.has(item.id))) : requestClose(tab)
          },
          {
            id: 'tab.closeToRight',
            title: 'Close to the Right',
            icon: 'i-lucide-arrow-right-to-line',
            disabled: !toRight.length,
            run: () => close(toRight)
          },
          {
            id: 'tab.closeOthers',
            title: group ? 'Close Other Tabs' : 'Close Others',
            icon: 'i-lucide-copy-x',
            disabled: !others.length,
            run: () => close(others)
          },
          {
            id: 'tab.closeAll',
            title: group ? 'Close All Tabs' : 'Close All',
            icon: 'i-lucide-list-x',
            run: () => close(shown)
          }
        ]
      }
    ]
    if (group)
      sections.push({
        id: 'group-layout',
        actions: [toggleGroup(tab, group), ...nameAndSaveGroup(group)]
      })
    else sections.push(...tabSections(tab, record, index))
    const path = tabPath(tab)
    if (path)
      sections.push({
        id: 'tab-location',
        actions: [
          {
            id: 'tab.revealInExplorer',
            title: 'Reveal in Project Explorer',
            icon: 'i-lucide-folder-search',
            run: () => actions.revealPath(path)
          }
        ]
      })
    return menuSectionsFromActions(sections, groupActionContext())
  }

  function tabSections(
    tab: EditorTab,
    record: SerializedTabGroup | null,
    index: number
  ): AppActionGroup[] {
    const { id } = tab
    const state: AppAction[] = [
      {
        id: 'tab.pin',
        title: tab.preview ? 'Pin' : 'Unpin',
        icon: tab.preview ? 'i-lucide-pin' : 'i-lucide-pin-off',
        run: () => (tab.preview ? actions.pin(id) : actions.unpin(id))
      }
    ]
    if (props.tabHost.editors.tabs.isReloadableTab(tab))
      state.push({
        id: 'tab.reloadPreview',
        title: 'Reload Preview',
        icon: 'i-lucide-rotate-cw',
        run: () => reloadPreviewForTab(tab)
      })
    if (record && record.tabIds.length > 1)
      state.push(...nameAndSaveGroup(record), toggleGroup(tab, record))
    if (featureNavigation.members(tab).length > 1)
      state.push({
        id: 'tab.detachFeatureFile',
        title: 'Open in Separate Tab',
        icon: 'i-lucide-ungroup',
        run: () => void featureNavigation.state?.().detach(id)
      })
    const layout: AppAction[] = []
    if (props.canSplitTab(id))
      layout.push(
        {
          id: 'tab.splitLeft',
          title: 'Split Left',
          icon: 'i-lucide-panel-left',
          run: () => actions.splitTab({ tabId: id, side: 'before' })
        },
        {
          id: 'tab.splitRight',
          title: 'Split Right',
          icon: 'i-lucide-panel-right',
          run: () => actions.splitTab({ tabId: id, side: 'after' })
        }
      )
    const count = groupTabs().length
    if (index >= 0 && count > 1)
      layout.push(
        {
          id: 'tab.moveLeft',
          title: 'Move Left',
          icon: 'i-lucide-arrow-left',
          disabled: index === 0,
          run: () => void moveTabBy(tab, -1)
        },
        {
          id: 'tab.moveRight',
          title: 'Move Right',
          icon: 'i-lucide-arrow-right',
          disabled: index === count - 1,
          run: () => void moveTabBy(tab, 1)
        }
      )
    for (const other of props.otherGroups)
      layout.push({
        id: `tab.moveTo.${other.id}`,
        title: `Move to ${other.label}`,
        icon: 'i-lucide-square-arrow-right',
        run: () => actions.moveTab({ tabId: id, toGroupId: other.id })
      })
    return [
      { id: 'tab-state', actions: state },
      { id: 'tab-layout', actions: layout }
    ]
  }

  function requestClose(tab: EditorTab) {
    actions.requestClose(tab.id)
  }

  return {
    headerMenuGroupId,
    renameGroup,
    cancelRename: () => void setRenameGroup(null),
    submitGroupName,
    fileQuery,
    setFileQuery,
    addFileItems,
    addFilesLoading,
    addFilesError,
    retryHeaderMenu,
    setTabMenuOpen,
    tabMenuMode,
    openGroupMenu,
    tabMenuItems,
    requestClose
  }
}

export type TabMenu = ReturnType<typeof createTabMenu>
