import { createMemo } from '@solidjs/signals'
import { isReadonlyResourcePath } from '../resources/resourceAccess'
import type { SerializedTabGroup, TabGroupSection } from './tabGroups'
import { keepUnchanged } from '~/utils/publication'
import { isSourceDocumentTab, type IdeTab } from './ideTabs'
import { isEditableTab } from './tabHost'
import { useFeatureTabNavigation } from './useFeatureTabNavigation'
import { normalizeDocumentPath } from './documentIdentity'
import type { SalpEditorGroupInput } from './useSalpEditorGroup'

/** Tab icons for editors that aren't text editors and don't set their own icon. */
const EDITOR_TAB_KIND_ICONS: Partial<Record<IdeTab['kind'], string>> = {
  audio: 'i-lucide-audio-lines',
  diff: 'i-lucide-git-compare'
}
/** Kind labels for tabs that are titled `Kind · name` and don't set a `titlePrefix`. */
const EDITOR_TAB_KIND_TAGS: Partial<Record<IdeTab['kind'], string>> = { diff: 'Diff' }

export function createTabLabels(props: SalpEditorGroupInput) {
  const featureNavigation = useFeatureTabNavigation({
    tabs: () => props.tabs,
    currentTabs: props.currentTabs,
    groupId: () => props.group.id,
    activeTabId: () => props.group.activeTabId,
    resolveFileIcon: path => props.resolveFileIcon?.(path) ?? fileIcon(path)
  })
  const groupRecords = createMemo(() => featureNavigation.state?.().read().groups ?? [])
  // Most changes affect at most one section, so keep the other section objects.
  const tabSections = createMemo<TabGroupSection[]>(before => {
    const groups = featureNavigation.state?.()
    const { group, tabs } = props
    const records = groupRecords()
    const sections = groups
      ? groups.renderSections(group.id).map(section => ({
          ...section,
          group: records.find(record => record.id === section.group?.id) ?? section.group
        }))
      : group.tabIds
          .flatMap(id => tabs.find(tab => tab.id === id) ?? [])
          .map(tab => ({ id: tab.id, group: null, tabs: [tab], collapsed: false }))
    return keepUnchanged(before, sections, 'tabs')
  })
  const groupTabs = createMemo(() => tabSections().flatMap(section => section.tabs))
  const groupsByTab = createMemo(() => {
    const byTab = new Map<string, SerializedTabGroup>()
    for (const group of groupRecords()) for (const id of group.tabIds) byTab.set(id, group)
    return byTab
  })
  const tabGroup = (tab: IdeTab) => groupsByTab().get(tab.id) ?? null

  function tabGroupDirty(ids: readonly string[]): boolean {
    return ids.some(id => props.tabHost.readDirty(id))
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
  function tabIcon(tab: IdeTab): { name: string; color?: string } {
    if (tab.readonly || isReadonlyResourcePath(tab.path)) return { name: 'i-lucide-lock-keyhole' }
    if (featureNavigation.available(tab)) {
      const { icon, color } =
        featureNavigation.appearance(tab) ?? fileIcon(featureNavigation.path(tab))
      return { name: icon, color }
    }
    return {
      name: tab.presentation?.icon ?? EDITOR_TAB_KIND_ICONS[tab.kind] ?? 'i-lucide-file'
    }
  }

  function tabLabel(tab: IdeTab) {
    const group = tabGroup(tab)
    if (group && !group.expanded) return group.label
    // The kind is shown as a separate label (see `tabKind`).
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
    const document = props.documentIds.get(normalizeDocumentPath(tabPath(tab)))
    if (document) return document
    return isSourceDocumentTab(tab) ? tab.documentId : ''
  }

  function tabPath(tab: IdeTab): string {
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
    tabDocumentId,
    tabPath
  }
}

export type TabLabels = ReturnType<typeof createTabLabels>
