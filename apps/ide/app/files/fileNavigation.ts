import type { Accessor } from '@solidjs/signals'
import type { WorkspaceDocuments } from './useWorkspaceDocuments'
import { whenSettled } from '~/shared/settled'
import { createLocationHistory, type DocumentLocation } from '~/workbench/editor/locationHistory'
import { sameDocumentPath } from '~/workbench/editor/documentIdentity'
import { claimFocus } from '~/workbench/editor/openingFocus'
import type { ExplorerOpenOptions, OpenRequests } from './openRequests'

export type EditorFocusHandle = {
  focusEditor?: () => void
  revealPath?: (
    path: string,
    line?: number,
    column?: number,
    tabId?: string,
    isCurrent?: () => boolean
  ) => Promise<void> | void
}

/** Goes to a place in a file, and back to earlier ones. */
export function createFileNavigation(options: {
  documents: WorkspaceDocuments
  projectNow(): unknown
  requests: OpenRequests
  editor: Accessor<EditorFocusHandle | null>
  startSession(): void
  /** Returns the ID of the tab that shows the file, or null if it didn't open. */
  openFile(path: string, openOptions: ExplorerOpenOptions): Promise<string | null>
  fail(title: string, error: unknown): void
}) {
  const { documents, requests, editor, startSession, openFile, fail } = options

  function locationNow(requireSelection = false): DocumentLocation | null {
    const tab = documents.groupStore.getActiveTab()
    if (!tab?.path) return null
    const text = documents.getResource(tab.path)?.document.text
    const state = documents.tabState.current<{
      textSelection?: { ranges?: Array<{ head?: number }>; main?: number }
    }>(tab.id)
    const selection = state?.textSelection
    const head = selection?.ranges?.[selection.main ?? 0]?.head
    if (requireSelection && head == null) return null
    const offset = Math.max(0, Math.min(text?.length ?? 0, head ?? 0))
    const line = text?.lineAt(offset) ?? 0
    return {
      path: tab.path,
      line: line + 1,
      column: offset - (text?.lineStart(line) ?? 0) + 1,
      tabId: tab.id
    }
  }
  const navigation = createLocationHistory({
    scope: options.projectNow,
    current: () => locationNow(true),
    open: (location, current) =>
      openFileLocation(location.path, location.line, location.column, current, {
        record: false,
        tabId: location.tabId
      })
  })

  function selectTab(select: () => void, reason: 'select' | 'focus' = 'select') {
    const previous = documents.groupStore.getActiveTab()?.id
    const origin = locationNow()
    // Focus can follow an open that is still in progress.
    if (reason === 'select') requests.cancel()
    select()
    startSession()
    const target = locationNow()
    if (previous !== documents.groupStore.getActiveTab()?.id && target)
      navigation.record(origin, target)
  }

  /** Resolve a file and its location as one cancelable navigation gesture. */
  async function openFileLocation(
    path: string,
    line?: number,
    column?: number,
    current: () => boolean = () => true,
    {
      record = true,
      tabId,
      inTab = false
    }: { record?: boolean; tabId?: string; inTab?: boolean } = {}
  ): Promise<boolean> {
    const activation = requests.captureOwner(path)
    const origin = locationNow()
    const isCurrent = () => activation() && current()
    if (!isCurrent()) return false
    const tab = tabId ? documents.groupStore.getTab(tabId) : undefined
    const group =
      tab && sameDocumentPath(tab.path, path)
        ? documents.groupStore.listGroups().find(group => group.tabIds.includes(tab.id))
        : undefined
    const mayFocus = claimFocus()
    const open = (openOptions: ExplorerOpenOptions) =>
      requests.withFocusPolicy(openOptions, () => openFile(path, openOptions))
    let pending: Promise<string | null>
    if (tab && group) {
      requests.begin()
      documents.setActiveTab(group.id, tab.id)
      pending = Promise.resolve(tab.id)
    } else if (inTab) {
      // A group has one text view per path. Give a same-file definition its own view.
      const source = documents.groupStore.getActiveTab()
      const same = source && sameDocumentPath(source.path, path)
      const groupId = documents.groupStore.getFocusedGroupId()
      const beside = same && documents.canCreateGroupBeside()
      pending = open({
        isCurrent,
        preview: false,
        forceText: true,
        beside: beside ? { groupId, side: 'after' } : undefined,
        targetGroupId:
          same && !beside
            ? documents.groupStore.listGroups().find(group => group.id !== groupId)?.id
            : undefined
      })
    } else pending = open({ isCurrent })
    const request = requests.latestNow()
    try {
      const id = await pending
      await whenSettled()
      if (
        !id ||
        !isCurrent() ||
        !requests.isLatest(request) ||
        documents.groupStore.getActiveTab()?.id !== id
      )
        return false
      const resolvedPath = documents.groupStore.getTab(id)?.path ?? path
      await editor()?.revealPath?.(
        resolvedPath,
        line,
        column,
        id,
        () => activation() && requests.isLatest(request)
      )
      if (!isCurrent() || !requests.isLatest(request)) return false
      // The place can be in the tab that is open already, which nothing has opened now.
      if (mayFocus()) editor()?.focusEditor?.()
      if (record)
        navigation.record(origin, {
          path: resolvedPath,
          line: line ?? 1,
          column: column ?? 1,
          tabId: id
        })
      return true
    } catch (cause) {
      if (isCurrent() && requests.isLatest(request)) fail('Could not open file', cause)
      return false
    }
  }

  return { history: navigation, locationNow, selectTab, openFileLocation }
}
