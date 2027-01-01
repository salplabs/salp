import { whenSettled } from '~/runtime/settled'
import { createEffect, createMemo, onCleanup, onSettled, setContext } from '@solidjs/signals'
import { untrack } from '@solidjs/signals'

import type { LanguageServerConnection } from '@salplabs/ide-runtime/protocol'
import type { IdeLanguageClient } from '../lsp/ideLanguageClient'
import type { DiscardedEdits } from '../resources/discardedEdits'
import type { DocumentResource } from '../resources/editorResources'
import { hasUnsavedResourceChangesNow } from '@salplabs/ide-core/workspace'
import { useIdeWorkspace } from './useIdeWorkspace'
import { sameDocumentPath } from './documentIdentity'
import { isSourceDocumentTab } from './ideTabs'
import { TabGroupsKey } from './tabGroups'
import { isFormattableDocumentPath } from '../lsp/documentPathKinds'
import { formatOnSaveEnabled } from './formatOnSave'
import { useHorizontalSplitSizes } from '../panels/useHorizontalSplitSizes'
import { MAX_EDITOR_GROUPS } from './ideGroups'
import { bindEditorDropTarget, installFileDropMonitor, type TabSplitDropHandlers } from './dnd'
import type { MountedGroup } from './groupInput'
import { isReadonlyTab } from '../resources/resourceAccess'
import { editorCatalog } from '~/workbench/editor/editorCatalog'
import type { FooterHint } from '../panels/footerHints'
import { flushResourceWork, hasRunningWorkNow } from '../resources/resourcePendingWork'
import type { EditorTabCommand } from './tabCommands'
import type { EditorPaneHandle } from './editorRegistry'

type WorkspaceApi = ReturnType<typeof useIdeWorkspace>

export type SalpEditorWorkspaceInput = {
  documents: WorkspaceApi
  lspClient: IdeLanguageClient | null
  lspConnection: LanguageServerConnection | null
  /** Map a project-relative path to a stable file URI. */
  toFileUri: ((path: string) => string) | null
  fontSize: number
  tabSize: number
  /** Spaces per level in the project's files; null for tabs. */
  indentSpaces?: number | null
  /** Independent save-format policies for supported text documents. */
  formatOnSaveJson: boolean
  formatOnSaveJsonc: boolean
  formatOnSaveMcfunction: boolean
  formatOnSaveScript: boolean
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
  setHints(hints: FooterHint[]): void
}

export function useSalpEditorWorkspace(
  props: SalpEditorWorkspaceInput,
  actions: EditorWorkspaceActions
) {
  const docs = props.documents
  setContext(TabGroupsKey, () => docs.tabGroups)

  docs.tabHost.configureRegistry(editorCatalog())

  const { groups, tabs, focusedGroupId, tabHost } = docs

  const mounted = new Map<string, MountedGroup>()
  function bindGroup(id: string, group: MountedGroup) {
    mounted.set(id, group)
    return () => {
      if (mounted.get(id) === group) mounted.delete(id)
    }
  }
  function paneOf(tabId: string): EditorPaneHandle | null | undefined {
    const owner = groups().find(group => group.activeTabId === tabId)
    if (owner) return mounted.get(owner.id)?.handleNow()
    for (const group of mounted.values()) {
      const pane = group.hiddenNow().get(tabId)
      if (pane) return pane
    }
  }
  const allPanes = () =>
    [...mounted.values()].flatMap(group =>
      [group.handleNow() ?? [], ...group.hiddenNow().values()].flat()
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

  function focusedGroup() {
    // Track the signal, so that views update on a focus change. The store already has the new focus
    // when a command runs.
    void focusedGroupId()
    return mounted.get(docs.groupStore.getFocusedGroupId())
  }

  const focusedEditorNow = () => focusedGroup()?.handleNow()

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
  let previousTabs = tabs().map(tab => tab.id)
  createEffect(
    () => tabs().map(tab => tab.id),
    next => {
      const previous = previousTabs
      previousTabs = next
      const nextIds = new Set(next)
      for (const id of previous) {
        if (!nextIds.has(id)) untrack(() => tabHost.release(id))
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
        actions.setHints(mounted.get(groupId)?.footerHints() ?? [])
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

  const unsavedPaths = (documents: readonly DocumentResource[]) => [
    ...new Set(documents.flatMap(document => document.sourcePaths ?? []))
  ]

  function formatPolicyFor(path: string): boolean {
    return formatOnSaveEnabled(path, {
      json: props.formatOnSaveJson,
      jsonc: props.formatOnSaveJsonc,
      mcfunction: props.formatOnSaveMcfunction,
      script: props.formatOnSaveScript
    })
  }

  /**
   * Format a file no text editor holds, such as one a studio edits. It adds no
   * undo step, so undo in the studio still steps over whole edits.
   */
  async function formatResource(path: string): Promise<boolean> {
    const resource = docs.getResource(path)
    if (!resource) return false
    const { formatText } = docs.resources.services
    return resource
      .edit(() => formatText(path, resource.snapshot().source), { amend: true })
      .catch(() => false)
  }

  /** Whether a file is formatted on save: as set, and always once a studio wrote it out anew. */
  function formatsOnSave(path: string): boolean {
    if (!isFormattableDocumentPath(path)) return false
    const resource = docs.getResource(path)
    return (
      formatPolicyFor(path) ||
      !!resource?.transactionEntries('undo').some(({ rewrites }) => rewrites.has(resource))
    )
  }

  async function formatForSave(path: string): Promise<boolean> {
    if (!formatsOnSave(path)) return false

    try {
      const { lspClient: client, indentSpaces } = props
      const resource = docs.getResource(path)
      const uri = props.toFileUri?.(path)
      const file = uri ? client?.documents.get(uri) : undefined
      // The server knows the text of open files already, and answers with an edit
      // that editors show and undo like any other.
      if (client && file && file.document === resource?.document)
        return await client.format(file, {
          tabSize: indentSpaces ?? props.tabSize,
          insertSpaces: indentSpaces != null
        })
      return await formatResource(path)
    } catch {
      // Formatting is best-effort and must never prevent the save itself.
      return false
    }
  }

  async function saveActiveWithoutFormatting() {
    await saveActive({ format: false })
  }

  async function saveActive(options: { format?: boolean } = {}) {
    const activeTab = docs.groupStore.getActiveTab(docs.groupStore.getFocusedGroupId())
    await focusedEditorNow()?.flush?.()
    const initialFile = isSourceDocumentTab(activeTab) ? docs.getResource(activeTab.path) : null
    if (activeTab && options.format !== false) {
      // A studio settles its own edits before its files show them.
      if (!initialFile) await flushTab(activeTab.id)
      const paths = unsavedPaths(docs.tabHost.unsavedDocuments(activeTab.id))
      if (initialFile) await formatForSave(initialFile.path)
      // Even one a text editor shows too: its own format would add an undo step.
      for (const path of paths)
        if (!sameDocumentPath(path, initialFile?.path ?? '') && formatsOnSave(path))
          await formatResource(path)
    }
    if (activeTab && (await docs.tabHost.save(activeTab.id))) return
    if (initialFile && docs.isDirtyNow(initialFile.path)) await docs.resources.save([initialFile])
  }

  /**
   * Reverts the tab that is active now, even if another one is shown by the time it runs. Reverts
   * nothing and returns false if the tab has unsaved edits that aren't in `discarded`.
   */
  function captureRevert() {
    const tab = docs.groupStore.getActiveTab(docs.groupStore.getFocusedGroupId())
    if (!tab) return null
    /** The pane that shows the tab, once it has followed the last switch. */
    const pane = async () => {
      await whenSettled()
      return paneOf(tab.id)
    }
    const revert = async (discarded?: DiscardedEdits): Promise<boolean> => {
      let canRevert = false
      await docs.controller.discardDirty({
        async revert() {
          await (await pane())?.flush?.()
          const shown = await pane()
          const unsaved = docs.unsavedWork.filesNow({ editedBy: tab.id })
          canRevert = unsaved.every(resource => discarded?.includes(resource))
          if (!canRevert) return
          if (shown?.revert && !isReadonlyTab(tab)) await shown.revert()
          else await docs.tabHost.revert(tab.id)
        }
      })
      return canRevert
    }
    return { id: tab.id, revert }
  }

  function canRevertActive(): boolean {
    const activeTab = docs.activeTab()
    return activeTab ? docs.tabHost.isDirty(activeTab.id) : false
  }

  async function saveAll() {
    await docs.saveAll(async () => {
      for (const pane of allPanes()) await pane.flush?.()
      await docs.controller.flush()
      const unsaved = docs.resources
        .list()
        .filter(
          (resource): resource is DocumentResource =>
            resource.kind === 'document' && hasUnsavedResourceChangesNow(resource)
        )
      for (const path of unsavedPaths(unsaved)) await formatForSave(path)
    })
  }

  async function closeFile(tabId: string) {
    const tab = docs.tabs().find(entry => entry.id === tabId) ?? docs.groupStore.getTab(tabId)
    // Invalidate volatile editor sessions while the pane is still mounted. This
    // prevents a panel unmount hook from recreating a session just cleared by
    // useIdeWorkspace.closeTab().
    if (tab) paneOf(tab.id)?.beforeClose?.()
    docs.closeTab(tabId)
    if (tab) await docs.tabHost.close(tab.id)
  }

  /** The group with the focus if its file can change. */
  function editableGroup() {
    const group = focusedGroup()
    return group?.isReadonly() ? undefined : group
  }

  function canFormat() {
    return editableGroup()?.handle()?.canFormat?.() ?? false
  }

  function format(scope: 'auto' | 'document' = 'auto') {
    return editableGroup()?.handleNow()?.format?.(scope) ?? Promise.resolve(false)
  }

  async function revealPath(
    path: string,
    line?: number,
    column?: number,
    tabId?: string,
    isCurrent?: () => boolean
  ) {
    if (isCurrent?.() === false) return
    const tab = tabId ? docs.groupStore.getTab(tabId) : undefined
    const group =
      tab && sameDocumentPath(tab.path, path)
        ? docs.groupStore.listGroups().find(group => group.tabIds.includes(tab.id))
        : undefined
    if (group && tab) docs.setActiveTab(group.id, tab.id)
    else if (!docs.showFile(path) && docs.getResource(path)) docs.open({ path, preview: false })
    const target = docs.groupStore.getActiveTab()
    const ownsReveal = () =>
      !!target && docs.groupStore.getActiveTab() === target && isCurrent?.() !== false
    await whenSettled()
    if (ownsReveal()) focusedGroup()?.revealPosition(line, column, ownsReveal)
  }

  async function flushTab(tabId: string): Promise<void> {
    // A tab switch may have scheduled the old pane's unmount for this tick.
    // Let its close hook submit accepted edits before checking resource dirtiness.
    await whenSettled()
    const failures: unknown[] = []
    try {
      await paneOf(tabId)?.flush?.()
    } catch (error) {
      failures.push(error)
    }
    const session = docs.tabHost.get(tabId)
    const settled = await Promise.allSettled((session?.resources ?? []).map(flushResourceWork))
    for (const result of settled) {
      if (result.status === 'rejected') failures.push(result.reason)
    }
    if (failures.length === 1) throw failures[0]
    if (failures.length) throw new AggregateError(failures, 'Could not flush tab edits')
  }

  /** Whether a pane has input that its files don't have yet, or a file still reads or writes. */
  function hasUnfinishedEditsNow(): boolean {
    if (allPanes().some(pane => pane.hasPendingEdits?.())) return true
    return docs.tabHost.resources.list().some(hasRunningWorkNow)
  }

  /** By tab ID, the input of panes that no file has, such as a draft in Create Feature. */
  function inputsNow(): ReadonlyMap<string, string> {
    const inputs = new Map<string, string>()
    for (const { id } of docs.groupStore.listTabs()) {
      const pane = paneOf(id)
      if (pane?.hasPendingEdits?.()) inputs.set(id, pane.inputNow?.() ?? '')
    }
    return inputs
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
  // The panes save their state to the sessions first.
  onCleanup(() => Promise.resolve().then(() => docs.tabHost.clear()))

  const commands = {
    openTabMenu: () => focusedGroup()?.openTabMenu() ?? false,
    canOpenTabMenu: () => focusedGroup()?.canOpenTabMenu() ?? false,
    runTabCommand: (command: EditorTabCommand) => focusedGroup()?.runTabCommand(command) ?? false,
    canRunTabCommand: (command: EditorTabCommand) =>
      focusedGroup()?.canRunTabCommand(command) ?? false,
    closeFile,
    formatForSave,
    captureRevert,
    canRevertActive,
    saveActive,
    saveActiveWithoutFormatting,
    saveAll,
    canFormat,
    format,
    canCopySelection: () => focusedGroup()?.handle()?.canCopySelection?.() ?? false,
    canCutSelection: () => editableGroup()?.handle()?.canCutSelection?.() ?? false,
    canPasteClipboard: () => editableGroup()?.handle()?.canPasteClipboard?.() ?? false,
    copySelection: () => focusedEditorNow()?.copySelection?.(),
    cutSelection: () => editableGroup()?.handleNow()?.cutSelection?.(),
    pasteClipboard: () => editableGroup()?.handleNow()?.pasteClipboard?.(),
    flushTab,
    hasUnfinishedEditsNow,
    inputsNow,
    focusEditor: () => focusedGroup()?.focusEditor(),
    revealPath,
    getActionGroups: () => focusedGroup()?.toolbar() ?? [],
    canUndo: () => focusedGroup()?.history.canUndo ?? false,
    canRedo: () => focusedGroup()?.history.canRedo ?? false,
    selectAll: () => focusedEditorNow()?.selectAll?.(),
    getHistoryController: () => focusedGroup()?.history,
    getFooterHints: () => focusedGroup()?.footerHints() ?? []
  }

  return {
    commands,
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
    bindGroup,
    canSplitTab: docs.canSplitTabBeside
  }
}

export type SalpEditorWorkspaceView = ReturnType<typeof useSalpEditorWorkspace>
export type EditorCommands = SalpEditorWorkspaceView['commands']
