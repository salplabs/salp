import type { FeatureTabMenuMember } from '../../app/workbench/editor/featureTabMenuTypes'
import type { EditorFeatureMenu } from './contracts'

export type FeatureFileChoice = {
  id: string
  kind: 'feature' | 'file'
  label: string
  description?: string
  icon?: string
  color?: string
  dirty?: boolean
  current?: boolean
  added?: boolean
  targetId?: string
  member?: FeatureTabMenuMember
}

/** Every file row describes its folder; retained group members otherwise repeat their own name. */
function fileFolder(file: FeatureTabMenuMember) {
  const description = file.description ?? file.path
  if (description !== file.path) return description
  const slash = file.path.lastIndexOf('/')
  return slash > 0 ? file.path.slice(0, slash) : file.path
}

export function featureFileChoices(
  menu: EditorFeatureMenu | null,
  search: string
): FeatureFileChoice[] {
  if (!menu) return []
  const query = search.trim().toLowerCase()
  return menu.groups
    .map(group => ({
      ...group,
      id: `feature:${group.id}`,
      targetId: group.id,
      description: group.description ?? group.path,
      kind: 'feature' as const
    }))
    .filter(
      item => !query || `${item.label} ${item.description ?? ''}`.toLowerCase().includes(query)
    )
}

/** The group panel's two lists: files in the group, and files that can join it. */
export function groupPanelChoices(
  menu: EditorFeatureMenu | null,
  query: string
): { members: FeatureFileChoice[]; candidates: FeatureFileChoice[] } {
  if (!menu) return { members: [], candidates: [] }
  const choice = (file: FeatureTabMenuMember): FeatureFileChoice => ({
    ...file,
    id: file.tabId ? `tab:${file.tabId}:path:${file.path}` : `path:${file.path}`,
    kind: 'file',
    member: file,
    description: fileFolder(file),
    current: file.current ?? file.path === menu.path
  })
  if (menu.mode === 'add-files')
    return {
      members: (menu.members ?? menu.fileItems.filter(file => file.added)).map(choice),
      // The host already ranks project files by the add-files query.
      candidates: menu.fileItems.filter(file => !file.added).map(choice)
    }
  const seen = new Set<string>()
  const all = menu.sections
    .flatMap(section => section.members)
    .map(choice)
    .filter(item => !seen.has(item.id) && !!seen.add(item.id))
  const needle = query.trim().toLowerCase()
  return {
    members: all.filter(item => item.added),
    candidates: all.filter(
      item =>
        !item.added &&
        (!needle || `${item.label} ${item.member?.path ?? ''}`.toLowerCase().includes(needle))
    )
  }
}

/** Positional bridge IDs are admitted only while their complete visible command path still matches. */
export function featureMenuActionSignature(
  groups: readonly (readonly import('./contracts').EditorMenuItem[])[],
  id: string,
  parents: string[] = []
): string | null {
  for (const group of groups) {
    for (const item of group) {
      if (item.disabled) continue
      const path = [...parents, `${item.label}\0${item.icon ?? ''}`]
      if (item.id === id) return item.children?.length ? null : JSON.stringify(path)
      if (item.children) {
        const child = featureMenuActionSignature(item.children, id, path)
        if (child) return child
      }
    }
  }
  return null
}
