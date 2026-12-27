import { sameDocumentPath } from './documentIdentity'
import type { SavedTabGroup } from './savedTabGroups'
import type { useIdeWorkspace } from './useIdeWorkspace'

/** Follow the existing retained-view preference: focused pane and active group first. */
export function preferredSavedGroupsForFile(
  documents: ReturnType<typeof useIdeWorkspace>,
  path: string
): string[] {
  const panes = [...documents.groupStore.listGroups()].sort(
    (left, right) =>
      Number(right.id === documents.groupStore.getFocusedGroupId()) -
      Number(left.id === documents.groupStore.getFocusedGroupId())
  )
  const result: string[] = []
  for (const pane of panes) {
    const active = pane.activeTabId ? documents.tabGroups.groupForTab(pane.activeTabId) : null
    for (const id of new Set([...(active?.tabIds ?? []), ...pane.tabIds])) {
      const group = documents.tabGroups.groupForTab(id)
      if (
        !group ||
        !group.tabIds.some(member => sameDocumentPath(documents.tabGroups.memberPath(member), path))
      )
        continue
      const savedId = group.savedGroupId ?? group.id
      if (!result.includes(savedId)) result.push(savedId)
    }
  }
  return result
}

/** Choose an open matching bookmark, then newest metadata, with a stable ID tie-break. */
export function savedTabGroupForFile(
  groups: readonly SavedTabGroup[],
  path: string,
  preferredIds: readonly string[] = []
): SavedTabGroup | null {
  const rank = new Map(preferredIds.map((id, index) => [id, index]))
  return (
    groups
      .filter(group => group.members.some(member => sameDocumentPath(member.memberPath, path)))
      .sort((left, right) => {
        const preference =
          (rank.get(left.id) ?? Number.MAX_SAFE_INTEGER) -
          (rank.get(right.id) ?? Number.MAX_SAFE_INTEGER)
        return (
          preference ||
          right.updatedAt - left.updatedAt ||
          (left.id < right.id ? -1 : left.id > right.id ? 1 : 0)
        )
      })[0] ?? null
  )
}
