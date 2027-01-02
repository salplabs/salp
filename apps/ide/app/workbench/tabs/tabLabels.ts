import { createMemo } from '@solidjs/signals'
import { isReadonlyTab } from '~/workbench/resources/resourceAccess'
import { sectionsOf, type TabGroupSection } from './tabGroups'
import { keepUnchanged } from '~/shared/publication'
import type { EditorTab } from './editorTabs'
import { normalizeDocumentPath } from '~/workbench/editor/documentIdentity'
import { useFeatureTabNavigation } from './useFeatureTabNavigation'
import type { EditorGroupInput } from '~/workbench/editor/groupInput'

export function createTabLabels(props: EditorGroupInput) {
  const featureNavigation = useFeatureTabNavigation({
    descriptions: props.tabHost.editors.tabs,
    tabs: () => props.tabs,
    tabsNow: () => props.store.listTabs(),
    groupId: () => props.group.id,
    activeTabId: () => props.group.activeTabId,
    resolveFileIcon: path => props.resolveFileIcon?.(path) ?? fileIcon(path)
  })
  const { groupsByTab } = featureNavigation
  const tabsById = createMemo(() => new Map(props.tabs.map(tab => [tab.id, tab])))
  const tabSections = createMemo<TabGroupSection[]>(before => {
    const { group } = props
    const byId = tabsById()
    return keepUnchanged(
      before,
      sectionsOf(group.tabIds, group.activeTabId, groupsByTab(), id => byId.get(id)),
      'tabs'
    )
  })
  const groupTabs = createMemo(() => tabSections().flatMap(section => section.tabs))
  const tabGroup = (tab: EditorTab) => groupsByTab().get(tab.id) ?? null

  function tabGroupDirty(ids: readonly string[]): boolean {
    return ids.some(id => props.tabHost.isDirty(id))
  }

  function fileIcon(path: string): { icon: string; color?: string } {
    const resolved = props.resolveFileIcon?.(path)
    if (resolved?.icon) return resolved
    const name = path.toLowerCase()
    if (name.endsWith('.json') || name.endsWith('.jsonc')) return { icon: 'i-lucide-braces' }
    if (/\.(?:ts|js|mjs|cjs)$/.test(name)) return { icon: 'i-lucide-file-code' }
    if (name.endsWith('.molang') || name.endsWith('.lang')) return { icon: 'i-lucide-file-type' }
    return { icon: 'i-lucide-file' }
  }

  /** The icon of a tab, from its file type or editor kind. */
  function tabIcon(tab: EditorTab): { name: string; color?: string } {
    if (isReadonlyTab(tab)) return { name: 'i-lucide-lock-keyhole' }
    if (featureNavigation.available(tab)) {
      const { icon, color } =
        featureNavigation.appearance(tab) ?? fileIcon(featureNavigation.path(tab))
      return { name: icon, color }
    }
    return { name: props.tabHost.editors.tabs.tabIcon(tab) }
  }

  function tabLabel(tab: EditorTab) {
    const group = tabGroup(tab)
    if (group && !group.expanded) return group.label
    // The kind is shown as a separate label (see `tabKind`).
    const prefix = tabKind(tab)
    return prefix ? tab.title.slice(prefix.length + 3) : tab.title
  }

  function tabKind(tab: EditorTab): string | undefined {
    const group = tabGroup(tab)
    const prefix = props.tabHost.editors.tabs.tabTitlePrefix(tab)
    return (!group || group.expanded) && prefix && tab.title.startsWith(`${prefix} · `)
      ? prefix
      : undefined
  }

  function tabBackIcon(tab: EditorTab) {
    const group = tabGroup(tab)
    if (!group || group.expanded) return null
    const other = group.recentTabIds.find(id => id !== tab.id)
    const member = other ? tabsById().get(other) : undefined
    return member ? tabIcon(member) : null
  }

  function tabDirty(tab: EditorTab): boolean {
    if (!props.tabHost.editors.tabs.isEditableTab(tab)) return false
    const group = tabGroup(tab)
    return (group && !group.expanded ? group.tabIds : [tab.id]).some(id =>
      props.tabHost.isDirty(id)
    )
  }

  function tabSaving(tab: EditorTab): boolean {
    return !!props.tabHost.resources.savingPaths[normalizeDocumentPath(tabPath(tab))]
  }

  function tabPath(tab: EditorTab): string {
    return featureNavigation.path(tab)
  }

  return {
    featureNavigation,
    fileIcon,
    groupTabs,
    tabSections,
    tabGroup,
    tabGroupDirty,
    tabIcon,
    tabLabel,
    tabKind,
    tabBackIcon,
    tabDirty,
    tabSaving,
    tabPath
  }
}

export type TabLabels = ReturnType<typeof createTabLabels>
