import type { OpenedProject } from '@salplabs/ide-runtime/browser/shell'
import type { useIdeWorkspace } from './useIdeWorkspace'
import { createTabId } from './ideTabs'
import {
  isRecoveryPath,
  needsFile,
  portableEditorTab,
  portableTab,
  restoredTab,
  type PortableEditorTab
} from './editorTabRecovery'
import { tabGroupMemberPath } from './tabs'
import { sameDocumentPath } from './documentIdentity'

export type SavedTabView = { memberPath: string; descriptor: PortableEditorTab }
type SavedTabViewHost = {
  documents: ReturnType<typeof useIdeWorkspace>
  project: OpenedProject
  isCurrent(): boolean
  /** A saved layout may explicitly contain independent views of the same source. */
  usedTabIds?: ReadonlySet<string>
  /** Reuse only this bookmark’s grouped views; standalone tabs keep their identity. */
  savedGroupId?: string
  /** A connected-file open remains in this pane and never borrows another group’s view. */
  targetPaneId?: string
  targetTabGroupId?: string | null
  targetAnchorTabId?: string
  activate?: boolean
}
function sorted(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sorted)
  if (value && typeof value === 'object')
    return Object.fromEntries(
      Object.entries(value)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([key, item]) => [key, sorted(item)])
    )
  return value
}
function savedTabViewIdentity(view: SavedTabView): string {
  return JSON.stringify(sorted(view))
}

export type PreparedSavedTabView = {
  /** Reserved before admission so two saved members cannot borrow the same view. */
  readonly id: string
  current(): boolean
  commit(options?: { activate?: boolean }): string | null
}

/** Restore resources and cold view lifecycles without publishing a tab or changing focus. */
export async function prepareSavedTabView(
  host: SavedTabViewHost,
  view: SavedTabView
): Promise<PreparedSavedTabView | null> {
  const descriptor = portableEditorTab(view.descriptor)
  if (!descriptor || !isRecoveryPath(view.memberPath) || !host.isCurrent()) return null
  const { documents, project } = host
  const controller = documents.controller
  const operation = controller.captureOperation(
    () => host.isCurrent() && documents.controller === controller
  )
  const expected = savedTabViewIdentity({ memberPath: view.memberPath, descriptor })
  const matchesMember = (tab: import('./ideTabs').IdeTab) =>
    host.targetPaneId !== undefined
      ? documents.tabHost
          .representedPaths(tab)
          .some(path => sameDocumentPath(path, view.memberPath))
      : sameDocumentPath(tabGroupMemberPath(tab), view.memberPath)
  const canReuse = (tabId: string) => {
    if (host.usedTabIds?.has(tabId)) return false
    const group = documents.tabGroups.groupForTab(tabId)
    if (host.targetPaneId !== undefined) {
      const pane = documents.groupStore.listGroups().find(pane => pane.tabIds.includes(tabId))
      return (
        pane?.id === host.targetPaneId &&
        (group ? group.id === host.targetTabGroupId : tabId === host.targetAnchorTabId)
      )
    }
    if (host.savedGroupId !== undefined)
      return !!group && (group.savedGroupId ?? group.id) === host.savedGroupId
    return !group
  }
  for (const tab of documents.groupStore.listTabs()) {
    if (!canReuse(tab.id) || tab.kind !== descriptor.kind || !matchesMember(tab)) continue
    const identity = documents.tabHost.identity(tab)
    if (
      savedTabViewIdentity({ memberPath: view.memberPath, descriptor: portableTab(tab) }) !==
      expected
    )
      continue
    const current = () =>
      operation.isCurrent() &&
      canReuse(tab.id) &&
      documents.groupStore.listTabs().some(candidate => candidate === tab) &&
      documents.tabHost.identity(tab) === identity &&
      matchesMember(tab)
    return {
      id: tab.id,
      current,
      commit(options) {
        if (!current()) return null
        const owner = documents.groupStore.listGroups().find(group => group.tabIds.includes(tab.id))
        if (!owner) return null
        if ((options?.activate ?? host.activate) !== false) documents.setActiveTab(owner.id, tab.id)
        documents.pinTab(tab.id)
        return tab.id
      }
    }
  }
  const restored: Record<string, unknown> = { ...descriptor, id: createTabId(), preview: false }
  if (descriptor.sourceDocument) {
    let source = await operation.run(() => documents.readResourceSource(descriptor.path))
    if (source === undefined)
      source = await operation.run(() =>
        controller.readText(descriptor.path, path => project.fs.readText(path))
      )
    operation.assertCurrent()
    documents.openInBackground({ path: descriptor.path, content: source })
  }
  const tab = restoredTab(restored)
  if (!tab) return null
  if (
    needsFile(tab) &&
    controller.sources.getBytes(tab.path) === null &&
    !(await operation.run(() => project.fs.exists(tab.path)))
  )
    return null
  let transferred = false
  const current = () =>
    operation.isCurrent() &&
    (host.targetPaneId === undefined || !!documents.groupStore.getGroup(host.targetPaneId))
  if (!current()) return null
  return {
    id: tab.id,
    current,
    commit(options) {
      if (!current()) return null
      if (transferred) return tab.id
      const focusedPane = documents.groupStore.getFocusedGroupId()
      const activate = options?.activate ?? host.activate
      if (host.targetPaneId !== undefined) documents.focusGroup(host.targetPaneId)
      // Reservations are final: admitting a different reused ID here could let a
      // later saved member borrow it again and collapse independent view identities.
      // Include member presentation metadata in the first immutable publication.
      tab.featureSlot = {
        ...tab.featureSlot,
        id: tab.featureSlot?.id ?? tab.id,
        groupKey: tab.featureSlot?.groupKey ?? null,
        memberPath: view.memberPath,
        selected: true
      }
      let result: ReturnType<typeof documents.openEditorTab>
      try {
        result = documents.openEditorTab(tab, () => false, { preserveViewIdentity: true, activate })
      } finally {
        if (
          activate === false &&
          documents.groupStore.getFocusedGroupId() !== focusedPane &&
          documents.groupStore.getGroup(focusedPane)
        )
          documents.focusGroup(focusedPane)
      }
      transferred = true
      return result.tab.id
    }
  }
}

/** Connected-file opens use the same cold preparation and current-owner admission. */
export async function openSavedTabView(
  host: SavedTabViewHost,
  view: SavedTabView
): Promise<string | null> {
  let prepared = await prepareSavedTabView(host, view)
  // The tab it found can be renamed or closed before this continues.
  if (prepared && !prepared.current()) prepared = await prepareSavedTabView(host, view)
  return prepared?.commit() ?? null
}

type TabGroupViewHost = Pick<SavedTabViewHost, 'documents' | 'project' | 'isCurrent'> & {
  paneId: string
  anchorTabId: string
  activate?: boolean
}

/** Share document resources while reconstructing independent feature-owned view lifecycles. */
export async function openTabGroupView(
  host: TabGroupViewHost,
  viewTabId: string,
  memberPath?: string
): Promise<string | null> {
  const { documents } = host
  const anchor = documents.groupStore.listTabs().find(tab => tab.id === host.anchorTabId)
  const source = documents.groupStore.listTabs().find(tab => tab.id === viewTabId)
  const pane = documents.groupStore.getGroup(host.paneId)
  const targetGroup = documents.tabGroups.groupForTab(host.anchorTabId)
  if (!anchor || !source || !pane?.tabIds.includes(anchor.id)) return null
  const path = memberPath ?? tabGroupMemberPath(source)
  if (
    !documents.tabHost
      .representedPaths(source)
      .some(sourcePath => sameDocumentPath(path, sourcePath))
  )
    return null
  const current = () =>
    host.isCurrent() &&
    documents.groupStore.getGroup(host.paneId) === pane &&
    pane.tabIds.includes(anchor.id) &&
    documents.tabGroups.groupForTab(anchor.id) === targetGroup &&
    documents.groupStore.listTabs().some(tab => tab === anchor) &&
    documents.groupStore.listTabs().some(tab => tab === source) &&
    documents.tabHost
      .representedPaths(source)
      .some(sourcePath => sameDocumentPath(path, sourcePath))
  if (!current()) return null
  return openSavedTabView(
    {
      documents,
      project: host.project,
      isCurrent: current,
      targetPaneId: host.paneId,
      targetTabGroupId: targetGroup?.id ?? null,
      targetAnchorTabId: host.anchorTabId,
      activate: host.activate
    },
    { memberPath: path, descriptor: portableTab(source) }
  )
}
