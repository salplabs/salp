import type { WorkspaceDocuments } from '~/files/useWorkspaceDocuments'
import type { useFileOpeners } from '~/files/useFileOpeners'
import type { ProjectLifetime } from '~/project/projectOperation'
import { sameDocumentPath } from '~/workbench/editor/documentIdentity'
import { viewMatchesEditor } from '~/workbench/editor/featureViewMembership'
import { openTabGroupView } from './savedTabViews'
import type { EditorTab } from './editorTabs'
import type { FeatureTabProject } from './featureTabProject'

export function featureFileOpener({
  documents,
  lifetime,
  fileOpeners,
  captureFeatureOwner
}: {
  documents: WorkspaceDocuments
  lifetime: ProjectLifetime
  fileOpeners: Pick<
    ReturnType<typeof useFileOpeners>,
    'fileEditorChoices' | 'openExplorerFileInGroup'
  >
  captureFeatureOwner(): object | null
}): FeatureTabProject['openFile'] {
  return async (path, groupId, isCurrent = () => true, relatedPaths, scope) => {
    const owner = captureFeatureOwner()
    const group = documents.groupStore.getGroup(groupId)
    const operation = lifetime.capture(
      () =>
        captureFeatureOwner() === owner &&
        documents.groupStore.getGroup(groupId) === group &&
        isCurrent()
    )
    if (!owner || !group || !operation || !operation.isCurrent()) return null
    const anchorTabId = scope?.anchorTabId
    const target = anchorTabId
      ? {
          documents,
          project: operation.project,
          isCurrent: operation.isCurrent,
          paneId: groupId,
          anchorTabId,
          activate: scope.activate
        }
      : null
    if (target) {
      const choice = scope?.editorType
        ? fileOpeners.fileEditorChoices(path).find(editor => editor.id === scope?.editorType)
        : undefined
      const matches = (tab: EditorTab) =>
        tab.kind !== 'agent' &&
        tab.kind !== 'diff' &&
        documents.tabHost.representedPaths(tab).some(source => sameDocumentPath(source, path)) &&
        (!scope?.editorType || (!!choice && viewMatchesEditor(tab, choice)))
      const { groupStore, tabGroups } = documents
      if (scope?.preferredTabId) {
        const tab = groupStore.getTab(scope.preferredTabId)
        if (tab && matches(tab)) return openTabGroupView(target, tab.id, path)
      } else {
        const local = tabGroups.groupForTab(target.anchorTabId)
        for (const id of [
          target.anchorTabId,
          ...(local?.recentTabIds ?? []),
          ...(local?.tabIds ?? [])
        ]) {
          const tab = groupStore.getTab(id)
          if (tab && matches(tab)) return openTabGroupView(target, id, path)
        }
        const existing = groupStore.listTabs().find(matches)
        if (existing) return openTabGroupView(target, existing.id, path)
      }
    }
    const tabId = await fileOpeners.openExplorerFileInGroup(
      path,
      groupId,
      operation.isCurrent,
      relatedPaths,
      { activate: scope?.activate, editorType: scope?.editorType }
    )
    if (!operation.isCurrent() || !tabId) return null
    if (!target) return tabId
    const existing = documents.tabGroups.groupForTab(tabId)
    if (
      !group.tabIds.includes(tabId) ||
      (existing && existing !== documents.tabGroups.groupForTab(target.anchorTabId))
    )
      return openTabGroupView(target, tabId, path)
    return tabId
  }
}
