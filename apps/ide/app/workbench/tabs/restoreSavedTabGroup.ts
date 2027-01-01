import type { EditorDocuments } from '~/workbench/editor/useIdeWorkspace'
import { sameDocumentPath } from '~/workbench/editor/documentIdentity'
import type { PreparedSavedTabView, SavedTabView } from './savedTabViews'
import type { SavedTabGroup } from './savedTabGroups'

export type SavedGroupHost = {
  documents: Pick<EditorDocuments, 'groupStore' | 'tabGroups' | 'setActiveTab'>
  prepareView(
    view: SavedTabView,
    isCurrent: () => boolean,
    usedTabIds?: ReadonlySet<string>,
    savedGroupId?: string
  ): Promise<PreparedSavedTabView | null>
}

export async function restoreSavedTabGroup(
  options: SavedGroupHost,
  saved: SavedTabGroup,
  current: () => boolean,
  keepOpenLayout: boolean,
  path?: string
) {
  const { id } = saved
  const existing =
    keepOpenLayout && options.documents.tabGroups.list().find(group => group.savedGroupId === id)
  if (existing) {
    const active = path
      ? existing.tabIds.find(id =>
          sameDocumentPath(options.documents.tabGroups.memberPath(id), path!)
        )
      : (existing.recentTabIds.find(tabId => existing.tabIds.includes(tabId)) ??
        existing.tabIds[0]!)
    if (!active) return null
    options.documents.setActiveTab(existing.paneId, active)
    return existing.id
  }
  const prepared: PreparedSavedTabView[] = []
  const prepareMember = async (index: number) => {
    const member = saved.members[index]!
    const others = prepared.filter((_, other) => other !== index)
    const view = await options.prepareView(
      member,
      current,
      new Set(others.map(other => other.id)),
      saved.members.length > 1 ? saved.id : undefined
    )
    if (!view && current())
      throw new Error(`Could not open ${member.memberPath}. The saved group was preserved.`)
    if (view) prepared[index] = view
  }
  for (const index of saved.members.keys()) {
    await prepareMember(index)
    if (!current()) return null
  }
  // A tab can be renamed while the other members load. Its member then needs another one.
  for (const [index, view] of prepared.entries()) {
    if (view.current()) continue
    await prepareMember(index)
    if (!current()) return null
  }
  const ids = prepared.map(view => view.id)
  if (
    ids.some(tabId => {
      const group = options.documents.tabGroups.groupForTab(tabId)
      return group && (group.savedGroupId ?? group.id) !== saved.id
    })
  )
    throw new Error('A saved view joined another tab group while reopening. Try again.')
  if (new Set(ids).size !== ids.length || prepared.some(view => !view.current()))
    throw new Error('A saved view changed while reopening. Try again.')
  // Commit without awaiting so the panes show the complete group in one update.
  for (const view of prepared) {
    if (!current() || view.commit({ activate: false }) !== view.id)
      throw new Error('A saved view is no longer available.')
  }
  if (ids.length === 1) {
    const pane = options.documents.groupStore.paneForTab(ids[0]!)
    if (!pane) throw new Error('The saved view is no longer available.')
    options.documents.setActiveTab(pane.id, ids[0]!)
    return ids[0]!
  }
  const requestedMember = path
    ? saved.members.findIndex(member => sameDocumentPath(member.memberPath, path!))
    : -1
  const record = options.documents.tabGroups.assemble(ids, {
    id: saved.id,
    label: saved.label,
    featureKey: saved.featureKey,
    expanded: saved.expanded,
    activeTabId: ids[requestedMember >= 0 ? requestedMember : saved.activeMember],
    recentTabIds: saved.recentMembers.flatMap(index => ids[index] ?? [])
  })
  if (!record) throw new Error('The saved group no longer has two distinct available views.')
  options.documents.tabGroups.linkSaved(record.id, saved.id)
  return record.id
}
