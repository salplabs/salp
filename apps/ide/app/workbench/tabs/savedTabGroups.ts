import type { IdeTab } from './ideTabs'
import type { TabGroupRecord } from './tabGroups'
import { portableTab } from './editorTabRecovery'
import { tabGroupMemberPath } from './tabs'
import { createVersionedJsonFile, type ProjectMetadataIo } from '~/project/projectMetadata'
import { isRecoveryPath, portableEditorTab } from './editorTabRecovery'
import type { SavedTabView } from './savedTabViews'

export type SavedTabGroup = {
  id: string
  name: string
  label: string
  featureKey: string | null
  expanded: boolean
  members: SavedTabView[]
  activeMember: number
  recentMembers: number[]
  createdAt: number
  updatedAt: number
}
export const SAVED_TAB_GROUPS_FILE = 'salp/tab-groups.json'
export type SavedTabGroupIo = ProjectMetadataIo

export type SavedLayout = Pick<
  SavedTabGroup,
  'label' | 'featureKey' | 'expanded' | 'members' | 'activeMember' | 'recentMembers'
>
export const savedView = (tab: IdeTab): SavedTabView => ({
  memberPath: tabGroupMemberPath(tab),
  descriptor: portableTab(tab)
})

export function sameMembership(saved: SavedTabGroup | undefined, layout: SavedLayout): boolean {
  return (
    !!saved &&
    saved.featureKey === layout.featureKey &&
    JSON.stringify(saved.members) === JSON.stringify(layout.members)
  )
}
export function layoutOf(
  group: TabGroupRecord,
  activeTabId: string | null,
  members: SavedTabView[]
): SavedLayout {
  const { tabIds, recentTabIds, label, featureKey, expanded } = group
  const active =
    activeTabId && tabIds.includes(activeTabId)
      ? activeTabId
      : (recentTabIds.find(id => tabIds.includes(id)) ?? tabIds[0]!)
  return {
    label,
    featureKey,
    expanded,
    members,
    activeMember: tabIds.indexOf(active),
    recentMembers: recentTabIds.map(id => tabIds.indexOf(id)).filter(index => index >= 0)
  }
}
function checked(value: unknown): SavedTabGroup | null {
  if (!value || typeof value !== 'object') return null
  const item = value as Partial<SavedTabGroup>
  if (
    typeof item.id !== 'string' ||
    !item.id ||
    item.id.length > 1024 ||
    typeof item.name !== 'string' ||
    !item.name.trim() ||
    item.name.length > 1024 ||
    typeof item.label !== 'string' ||
    !item.label ||
    item.label.length > 1024 ||
    !(item.featureKey === null || typeof item.featureKey === 'string') ||
    typeof item.expanded !== 'boolean' ||
    !Array.isArray(item.members) ||
    item.members.length < 1 ||
    item.members.length > 256 ||
    !Number.isInteger(item.activeMember) ||
    item.activeMember! < 0 ||
    item.activeMember! >= item.members.length ||
    !Array.isArray(item.recentMembers) ||
    !item.recentMembers.every(
      index => Number.isInteger(index) && index >= 0 && index < item.members!.length
    ) ||
    !Number.isFinite(item.createdAt) ||
    !Number.isFinite(item.updatedAt)
  )
    return null
  const members: SavedTabView[] = []
  for (const member of item.members) {
    if (!member || !isRecoveryPath(member.memberPath)) return null
    const descriptor = portableEditorTab(member.descriptor)
    if (!descriptor) return null
    members.push({ memberPath: member.memberPath, descriptor })
  }
  return {
    id: item.id,
    name: item.name,
    label: item.label,
    featureKey: item.featureKey,
    expanded: item.expanded,
    members,
    activeMember: item.activeMember!,
    recentMembers: [...new Set(item.recentMembers)].slice(0, 2),
    createdAt: item.createdAt!,
    updatedAt: item.updatedAt!
  }
}

/** Project-owned bookmarks contain portable view descriptors, never working copies. */
export function createSavedTabGroupStore(io: SavedTabGroupIo) {
  const file = createVersionedJsonFile<SavedTabGroup>(io, {
    label: 'Saved tab group file',
    key: 'groups',
    decode(entries) {
      const groups = entries.map(checked)
      if (
        groups.some(group => !group) ||
        new Set(groups.map(group => group!.id)).size !== groups.length
      )
        throw new Error(
          'Saved tab group file contains invalid view metadata. Its contents were preserved.'
        )
      return groups as SavedTabGroup[]
    }
  })
  return {
    list: file.read,
    save(value: SavedTabGroup): Promise<SavedTabGroup> {
      const group = checked(value)
      if (!group)
        return Promise.reject(new Error('This tab group does not have a portable saved layout.'))
      return file.update(groups => {
        const prior = groups.findIndex(item => item.id === group.id)
        if (prior < 0) groups.push(group)
        else groups[prior] = group
        return { entries: groups, result: group }
      })
    },
    /** Update only an existing bookmark, preserving concurrent name edits and removals. */
    sync(id: string, layout: SavedLayout, isCurrent: () => boolean): Promise<boolean> {
      return file.update(groups => {
        const prior = groups.findIndex(group => group.id === id)
        if (!isCurrent() || prior < 0) return { entries: groups, result: false, write: false }
        const saved = groups[prior]!
        const value = checked({
          ...saved,
          ...layout,
          label: layout.featureKey ? layout.label : saved.name,
          updatedAt: Date.now()
        })
        if (!value) throw new Error('This tab group does not have a portable saved layout.')
        groups[prior] = value
        return { entries: groups, result: true }
      })
    },
    rename(id: string, name: string): Promise<boolean> {
      const label = name.trim()
      if (!label || label.length > 1024) return Promise.resolve(false)
      return file.update(groups => {
        const group = groups.find(item => item.id === id)
        if (!group) return { entries: groups, result: false, write: false }
        group.name = label
        if (group.featureKey === null) group.label = label
        group.updatedAt = Date.now()
        return { entries: groups, result: true }
      })
    },
    remove(id: string): Promise<boolean> {
      return file.update(groups => {
        const remaining = groups.filter(group => group.id !== id)
        return {
          entries: remaining,
          result: remaining.length !== groups.length,
          write: remaining.length !== groups.length
        }
      })
    }
  }
}
