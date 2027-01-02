import { whenSettled } from '~/shared/settled'
import { createEffect, createMemo, onCleanup, onSettled, setContext } from '@solidjs/signals'
import { untrack } from '@solidjs/signals'

import type { LanguageServerConnection } from '@salplabs/ide-runtime/protocol'
import type { AppLanguageClient } from '~/language/client/appLanguageClient'
import type { EditorDocuments } from './useWorkspace'
import { isExternalPath } from '~/workbench/recovery/recoveryCapture'
import { TabGroupsKey } from '~/workbench/tabs/tabGroups'
import { useHorizontalSplitSizes } from '~/workbench/editorPanels/useHorizontalSplitSizes'
import { MAX_EDITOR_GROUPS } from '~/workbench/tabs/editorGroups'
import { bindEditorDropTarget, installFileDropMonitor, type TabSplitDropHandlers } from './dnd'
import type { FooterHint } from '~/workbench/editorPanels/footerHints'

export type SalpEditorWorkspaceInput = {
  documents: EditorDocuments
  lspClient: AppLanguageClient | null
  lspConnection: LanguageServerConnection | null
  /** Map a project-relative path to a stable file URI. */
  toFileUri: ((path: string) => string) | null
  fontSize: number
  tabSize: number
  /** Spaces per level in the project's files; null for tabs. */
  indentSpaces?: number | null
  resolveFileIcon: ((path: string) => { icon: string; color?: string }) | null
}

export type EditorWorkspaceActions = {
  /** Closes the tabs, all or none. */
  requestClose(tabIds: readonly string[]): void
  updateCursor(cursor: { line: number; column: number }): void
  openPath(file: {
    path: string
    preview?: boolean
    beside?: { groupId: string; side: 'before' | 'after' }
    targetGroupId?: string
  }): void
  getFooterHints(): FooterHint[]
  setHints(hints: FooterHint[]): void
}

export function useSalpEditorWorkspace(
  props: SalpEditorWorkspaceInput,
  actions: EditorWorkspaceActions
) {
  const docs = props.documents
  setContext(TabGroupsKey, () => docs.tabGroups)

  const { groups, tabs, focusedGroupId, tabHost } = docs

  createEffect(
    createMemo(() => {
      const tab = docs.activeTab()
      const isProjectFile =
        tab?.path &&
        !tab.readonly &&
        docs.editors.tabs.followsFile(tab) &&
        !isExternalPath(tab.path)
      return isProjectFile ? tab.path : null
    }),
    path => {
      if (path) docs.recentFiles.add(path)
    }
  )

  const paneCount = createMemo(() => groups().length)
  const splits = useHorizontalSplitSizes({
    storageKey: 'salp-ide-editor-split-widths',
    paneCount,
    minPercent: 15
  })
  const splitSizeStyle = createMemo(() => splits.sizeStyle())

  function canSplitGroup(groupId: string): boolean {
    void groups()
    if (groups().length >= MAX_EDITOR_GROUPS) {
      return false
    }
    const group = groups().find(entry => entry.id === groupId)
    return !!group && docs.tabGroups.visibleTabs(groupId).length >= 2
  }

  function otherGroupsFor(groupId: string) {
    return groups()
      .map((group, index) => ({
        id: group.id,
        label: `Group ${index + 1}`
      }))
      .filter(group => group.id !== groupId)
  }

  /** UI effects release caches after canonical commands have changed membership. */
  const fileMembership = () => {
    docs.resources.read()
    return docs.resources.documents().map(document => document.path)
  }
  let previousFiles = fileMembership()
  createEffect(
    () => ({ files: fileMembership(), toFileUri: props.toFileUri, client: props.lspClient }),
    ({ files: next, toFileUri, client }) => {
      const previous = previousFiles
      previousFiles = next
      // By path: a renamed file keeps its document, but its old path is gone.
      const nextPaths = new Set(next)
      for (const path of previous) {
        if (!nextPaths.has(path) && toFileUri) untrack(() => client?.dropFile(toFileUri(path)))
      }
    }
  )
  function onGroupFocus(groupId: string) {
    if (docs.groupStore.getFocusedGroupId() === groupId) {
      return
    }
    docs.focusGroup(groupId)
    void whenSettled(() => {
      if (groupId === docs.groupStore.getFocusedGroupId())
        actions.setHints(actions.getFooterHints())
    })
  }

  function onGroupFooterHintsChange(groupId: string, hints: FooterHint[]) {
    if (groupId === docs.groupStore.getFocusedGroupId()) {
      actions.setHints(hints)
    }
  }

  function activateTab(groupId: string, tabId: string) {
    docs.setActiveTab(groupId, tabId)
  }

  function onPinTab(tabId: string) {
    docs.pinTab(tabId)
  }

  function onUnpinTab(tabId: string) {
    docs.unpinTab(tabId)
  }

  function requestClose(tabIds: readonly string[]) {
    actions.requestClose([...new Set(tabIds.flatMap(id => docs.tabGroups.closeTabIds(id)))])
  }

  function onCursor(payload: { line: number; column: number }, groupId: string) {
    if (groupId === docs.groupStore.getFocusedGroupId()) {
      actions.updateCursor(payload)
    }
  }

  function onSplitRight(groupId?: string) {
    if (groupId && groupId !== docs.groupStore.getFocusedGroupId()) {
      docs.focusGroup(groupId)
    }
    docs.splitRight()
  }

  function onGroupTab(payload: { tabId: string; targetTabId: string }) {
    docs.tabGroups.merge(payload.tabId, payload.targetTabId)
  }

  function onMoveTab(payload: {
    tabId: string
    toGroupId: string
    index?: number
    targetTabGroupId?: string | null
  }) {
    docs.moveTab(payload.tabId, payload.toGroupId, payload.index, payload.targetTabGroupId)
  }

  function onSplitTab(payload: { tabId: string; side: 'before' | 'after' }, groupId: string) {
    docs.splitTabBeside(payload.tabId, groupId, payload.side)
  }

  function onOpenPath(
    groupId: string,
    payload: { path: string; preview?: boolean; targetGroupId?: string }
  ) {
    if (docs.groupStore.getFocusedGroupId() !== groupId) {
      docs.focusGroup(groupId)
    }
    actions.openPath({
      path: payload.path,
      preview: payload.preview ?? false,
      ...(payload.targetGroupId ? { targetGroupId: payload.targetGroupId } : {})
    })
  }

  let uninstallSplitMonitor: (() => void) | null = null
  onSettled(() => {
    if (typeof document === 'undefined') return
    const handlers: TabSplitDropHandlers = {
      canSplitBeside: (tabId, groupId) => docs.canSplitTabBeside(tabId, groupId),
      splitBeside: (tabId, groupId, side) => {
        docs.splitTabBeside(tabId, groupId, side)
      },
      moveTabInGroup: (tabId, groupId) => {
        docs.moveTab(tabId, groupId)
      },
      canOpenExplorerBeside: groupId => {
        if (!docs.canCreateGroupBeside()) {
          return false
        }
        const group = groups().find(entry => entry.id === groupId)
        return !!group && group.tabIds.length > 0
      },
      openExplorerBeside: (path, groupId, side) => {
        actions.openPath({
          path,
          preview: false,
          beside: { groupId, side }
        })
      },
      openExplorerInGroup: (path, groupId) => {
        if (docs.groupStore.getFocusedGroupId() !== groupId) {
          docs.focusGroup(groupId)
        }
        actions.openPath({ path, preview: false, targetGroupId: groupId })
      }
    }
    const unbind = bindEditorDropTarget(document.documentElement, handlers)
    const uninstall = installFileDropMonitor(handlers)
    uninstallSplitMonitor = () => {
      unbind()
      uninstall()
    }
  })
  onCleanup(() => {
    uninstallSplitMonitor?.()
    uninstallSplitMonitor = null
  })
  return {
    tabHost,
    groups,
    tabs,
    focusedGroupId,
    splits,
    splitSizeStyle,
    canSplitGroup,
    otherGroupsFor,
    onGroupFocus,
    onGroupFooterHintsChange,
    activateTab,
    onPinTab,
    onUnpinTab,
    requestClose,
    onCursor,
    onSplitRight,
    onGroupTab,
    onMoveTab,
    onSplitTab,
    onOpenPath,
    canSplitTab: docs.canSplitTabBeside
  }
}
