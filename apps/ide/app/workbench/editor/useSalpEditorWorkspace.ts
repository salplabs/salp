import type { DraftSource } from '@salplabs/ide-runtime/protocol'
import { whenSettled } from '~/runtime/settled'
import { createEffect, createMemo, onCleanup, onSettled, setContext } from '@solidjs/signals'
import { untrack } from '@solidjs/signals'
import { bindProjectEditorServices } from './projectEditorServices'
import { useWorkbenchEditorActivation } from './useWorkbenchEditorActivation'

import type { LanguageServerConnection, OpenedProject } from '@salplabs/ide-runtime/protocol'
import { getAssetDocumentBytes } from '~/shared/preview/assetStore'
import type { DiscardedEdits } from '../resources/discardedEdits'
import type { DocumentResource, ProjectResourceServices } from '../resources/editorResources'
import { hasUnsavedResourceChangesNow } from '@salplabs/ide-core/workspace'
import { useIdeWorkspace } from './useIdeWorkspace'
import { sameDocumentPath } from './documentIdentity'
import { isSourceDocumentTab, type IdeTab } from './ideTabs'
import { TabGroupsKey } from './tabGroups'
import type { IdeLanguageClient } from '../lsp/ideLanguageClient'
import { isFormattableDocumentPath } from '../lsp/documentPathKinds'
import { formatOnSaveEnabled } from './formatOnSave'
import { useHorizontalSplitSizes } from '../panels/useHorizontalSplitSizes'
import { MAX_EDITOR_GROUPS } from './ideGroups'
import { bindEditorDropTarget, installFileDropMonitor, type TabSplitDropHandlers } from './dnd'
import type { useSalpEditorGroup } from './useSalpEditorGroup'
import { editorCatalog } from '~/workbench/editor/editorCatalog'
import type { FooterHint } from '../panels/footerHints'
import { flushResourceWork, hasPendingResourceWork } from '../resources/resourcePendingWork'
import type { EditorTabCommand } from './tabCommands'
import type { EditorPaneHandle } from './editorRegistry'

type WorkspaceApi = ReturnType<typeof useIdeWorkspace>

export type SalpEditorWorkspaceInput = {
  readonly: boolean
  documents: WorkspaceApi
  /** Connected LSP client for the active project. */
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
  /** Explicit project source/subscription port, independent of feature contexts. */
  projectResourceServices?: ProjectResourceServices | null
  /** Canonical project-selection events revoke/rebind services before another command. */
  subscribeProjectChange?: (
    listener: (previous: OpenedProject | null, next: OpenedProject | null) => void
  ) => () => void
  /** Definition-owned contexts made available to session factories. */
  editorContexts: Record<string, unknown> | null
  parseJsonc?: ProjectResourceServices['parseJsonc']
  /** Awaitable persistence boundary used by host-owned resource saves. */
  saveText: NonNullable<ProjectResourceServices['saveText']>
  saveBytes: NonNullable<ProjectResourceServices['saveBytes']>
  publishOverlay?: ProjectResourceServices['publishOverlay']
  publishBinaryOverlay?: ProjectResourceServices['publishBinaryOverlay']
  /** Project reads used when a session is explicitly discarded. */
  readExternalText?: ProjectResourceServices['readExternalText']
  readExternalBytes?: ProjectResourceServices['readExternalBytes']
  parseMcstructure?: ProjectResourceServices['parseMcstructure']
  assembleJigsawPreview?: ProjectResourceServices['assembleJigsawPreview']
  openMcstructureSession?: ProjectResourceServices['openMcstructureSession']
  /** Project file listing used by panes that scan pack documents. */
  listProjectFiles?: () => Promise<string[]> | string[]
  /** Web project folder handle for runtimes backed by File System Access. */
  webProjectRoot?: () =>
    | Promise<FileSystemDirectoryHandle | null>
    | FileSystemDirectoryHandle
    | null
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

  function createProjectPorts() {
    const captured = { ...props }
    const controller = docs.controller
    const activation = controller.captureOperation()
    const authoredProject = captured.projectResourceServices?.authoredProject
    if (authoredProject) controller.bindAuthoredProject(authoredProject)
    const operation = controller.captureOperation(
      () => !authoredProject || controller.ownsAuthoredProject(authoredProject)
    )
    const ports = {
      importExternalFile: (path: string) =>
        captured.projectResourceServices?.importExternalFile?.(path) ??
        Promise.reject(new Error('File import is unavailable')),
      authoredProject,
      lspClient: captured.lspClient,
      getContext: (key: string) => props.editorContexts?.[key] ?? null,
      listFiles: () =>
        captured.listProjectFiles?.() ?? docs.resources.documents().map(document => document.path),
      webProjectRoot: () => captured.webProjectRoot?.() ?? null,
      subscribeBytes: (path: string, listener: (bytes: Uint8Array) => void) =>
        captured.projectResourceServices?.subscribeBytes?.(path, listener) ?? (() => undefined),
      subscribeProjectChanges: (listener: (path: string) => void) =>
        captured.projectResourceServices?.subscribeProjectChanges?.(listener) ?? (() => undefined),
      previewEdit: captured.projectResourceServices?.previewEdit,
      publishOverlay: (path: string, source: DraftSource, dirty: boolean) => {
        return publishSourceOverlay(docs, captured.publishOverlay, { path, source, dirty })
      },
      publishBinaryOverlay: (path: string, bytes: Uint8Array, dirty: boolean) =>
        captured.publishBinaryOverlay?.(path, bytes, dirty),
      saveText: captured.saveText,
      saveBytes: captured.saveBytes,
      createText: async (path: string, source: string) => {
        const context = captured.projectResourceServices
        if (!context?.createText) throw new Error(`Creating files is not available for ${path}.`)
        await context.createText(path, source)
      },
      createBytes: async (path: string, bytes: Uint8Array) => {
        const context = captured.projectResourceServices
        if (!context?.createBytes) throw new Error(`Creating files is not available for ${path}.`)
        await context.createBytes(path, bytes)
      },
      formatText: async (path: string, source: string) =>
        (await captured.projectResourceServices?.formatText?.(path, source)) ?? source,
      deleteFile: async (path: string, discarded?: DiscardedEdits) => {
        const context = captured.projectResourceServices
        if (!context?.deleteFile) throw new Error(`Deleting is not available for ${path}.`)
        await context.deleteFile(path, discarded)
      },
      readText: async (path: string) => {
        const live = await docs.readResourceSource(path)
        if (live !== undefined) return live
        const context = captured.projectResourceServices
        if (context?.readText) return context.readText(path)
        throw new Error(`Text lookup is not available for ${path}.`)
      },
      readBytes: async (path: string) => {
        const live = getAssetDocumentBytes(docs.controller.sources, path)
        if (live) return live
        const context = captured.projectResourceServices
        if (context?.readBytes) return context.readBytes(path)
        throw new Error(`Byte lookup is not available for ${path}.`)
      },
      readExternalText: async (path: string) => {
        if (captured.readExternalText) return captured.readExternalText(path)
        const context = captured.projectResourceServices
        if (context?.readText) return context.readText(path)
        throw new Error(`Text lookup is not available for ${path}.`)
      },
      readExternalBytes: async (path: string) => {
        if (captured.readExternalBytes) return captured.readExternalBytes(path)
        return ports.readBytes(path)
      },
      parseMcstructure: captured.parseMcstructure,
      assembleJigsawPreview: captured.assembleJigsawPreview,
      openMcstructureSession: captured.openMcstructureSession,
      parseJsonc: async (source: string) => {
        if (captured.parseJsonc) return captured.parseJsonc(source)
        const context = captured.projectResourceServices
        if (context?.parseJsonc) return context.parseJsonc(source)
        return JSON.parse(source)
      },
      parseTextureSet: async (source: string) => {
        const context = captured.projectResourceServices
        if (context?.parseTextureSet) return context.parseTextureSet(source)
        return JSON.parse(source)
      },
      get assetStore() {
        return captured.projectResourceServices?.assetStore
      }
    }

    return {
      ports,
      controller,
      activation,
      resourceContext: captured.projectResourceServices,
      ownsProject: operation.isCurrent
    }
  }
  let servicePorts = createProjectPorts()
  let serviceOwner = bindProjectEditorServices(servicePorts.ports, servicePorts.ownsProject)
  let editorServices = serviceOwner.services

  // The language service is created after a project is opened. Keep the
  // definition-owned services object live so a tree tab mounted before LSP
  // startup can still acquire the shared headless document owner.
  createEffect(
    () => props.lspClient,
    client => {
      editorServices.lspClient = client
    },
    { defer: true }
  )
  docs.tabHost.configureRegistry(editorCatalog())
  docs.resources.bindServices(editorServices)

  const { groups, tabs, focusedGroupId, tabHost } = docs

  const synchronizeActivation = useWorkbenchEditorActivation({
    documents: docs,
    subscribeProjectChange: props.subscribeProjectChange,
    suspend: () => serviceOwner.rebind(null),
    synchronize() {
      const next = props.projectResourceServices
      const { controller } = servicePorts
      const sameActivation = controller === docs.controller && servicePorts.activation.isCurrent()
      if (sameActivation && servicePorts.resourceContext === next) return
      const nextPorts = createProjectPorts()
      const nextProject = next?.authoredProject
      const retainingAuthoredProject =
        sameActivation &&
        controller.authoredProject &&
        (next === null || (nextProject && controller.ownsAuthoredProject(nextProject)))
      if (retainingAuthoredProject) {
        // Open documents keep their `editorServices`. Newer services of the same project let
        // running requests finish. Without services, running requests fail.
        serviceOwner.rebind(next === null ? null : nextPorts.ports, nextPorts.ownsProject)
        if (nextProject) servicePorts = nextPorts
      } else {
        serviceOwner.revoke()
        servicePorts = nextPorts
        serviceOwner = bindProjectEditorServices(servicePorts.ports, servicePorts.ownsProject)
        editorServices = serviceOwner.services
      }
      docs.resources.bindServices(editorServices)
    }
  })
  // Handles services that change through props. Closing or switching a project goes through
  // `useWorkbenchEditorActivation` above. Not deferred: after a switch, the project can arrive
  // between this mount and the first run.
  createEffect(
    () => props.projectResourceServices,
    () => synchronizeActivation()
  )

  type Group = Pick<
    ReturnType<typeof useSalpEditorGroup>,
    | 'pane'
    | 'openTabMenu'
    | 'canOpenTabMenu'
    | 'runTabCommand'
    | 'canRunTabCommand'
    | 'localActionGroups'
    | 'runEditorAction'
    | 'canRunEditorAction'
    | 'getHistoryController'
    | 'getFooterHints'
  >
  type HiddenPanes = () => ReadonlyMap<string, EditorPaneHandle> | undefined
  const mounted = new Map<string, Group>()
  /** Of each group, the panes that stay built while another tab shows. */
  const hiddenPanes = new Map<string, HiddenPanes>()
  function bindGroup(id: string, group: Group, hidden?: HiddenPanes) {
    mounted.set(id, group)
    if (hidden) hiddenPanes.set(id, hidden)
    return () => {
      if (mounted.get(id) !== group) return
      mounted.delete(id)
      hiddenPanes.delete(id)
    }
  }
  function paneOf(tabId: string): EditorPaneHandle | null | undefined {
    const owner = groups().find(group => group.activeTabId === tabId)
    if (owner) return mounted.get(owner.id)?.pane()
    for (const hidden of hiddenPanes.values()) {
      const pane = hidden()?.get(tabId)
      if (pane) return pane
    }
  }
  const allPanes = () => [
    ...[...mounted.values()].flatMap(group => group.pane() ?? []),
    ...[...hiddenPanes.values()].flatMap(hidden => [...(hidden()?.values() ?? [])])
  ]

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

  function focusedEditor() {
    return focusedGroup()?.pane()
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

  /** Canonical selection/host admission, revoked in the same command as departure. */
  function isCurrentTab(groupId: string, tab: IdeTab): boolean {
    return docs.groupStore.getTab(tab.id) === tab && docs.groupStore.getActiveTab(groupId) === tab
  }
  /** Whether a tab is open in a group, whether or not it shows. */
  function isOpenTab(groupId: string, tab: IdeTab): boolean {
    return (
      docs.groupStore.getTab(tab.id) === tab &&
      !!docs.groupStore.getGroup(groupId)?.tabIds.includes(tab.id)
    )
  }

  function onGroupFocus(groupId: string) {
    if (docs.groupStore.getFocusedGroupId() === groupId) {
      return
    }
    docs.focusGroup(groupId)
    void whenSettled(() => {
      if (groupId === docs.groupStore.getFocusedGroupId())
        actions.setHints(mounted.get(groupId)?.getFooterHints() ?? [])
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

  async function publishSourceOverlay(
    owner: WorkspaceApi,
    publish: ProjectResourceServices['publishOverlay'],
    payload: { path: string; source: DraftSource; dirty?: boolean }
  ) {
    if (owner.getResource(payload.path)) {
      owner.pinFile(payload.path)
    } else {
      // Visual editors can originate from a model tab without an open text tab.
      // Materialize the source as a shared document so Save/Save All and
      // Build overlays use the same path and document resource as the code editor.
      const overlayDirty = payload.dirty ?? true
      owner.openInBackground({
        path: payload.path,
        content: payload.source.toString(),
        dirty: overlayDirty
      })
    }
    await publish?.(payload.path, payload.source, payload.dirty ?? true)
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
    const format = props.projectResourceServices?.formatText
    const resource = docs.getResource(path)
    if (!format || !resource) return false
    return resource
      .edit(() => format(path, resource.snapshot().source), { amend: true })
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
    await focusedGroup()?.pane()?.flush?.()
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
   * nothing and returns false if there are unsaved edits that aren't in `discarded`.
   */
  function captureRevert(): ((discarded?: DiscardedEdits) => Promise<boolean>) | null {
    const tab = docs.groupStore.getActiveTab(docs.groupStore.getFocusedGroupId())
    if (!tab) return null
    /** The pane that shows the tab, once it has followed the last switch. */
    const pane = async () => {
      await whenSettled()
      return paneOf(tab.id)
    }
    return async discarded => {
      let canRevert = false
      await docs.controller.discardDirty({
        async revert() {
          await (await pane())?.flush?.()
          const shown = await pane()
          canRevert = docs.unsavedWithinNow().every(resource => discarded?.includes(resource))
          if (!canRevert) return
          if (shown?.revert) await shown.revert()
          else await docs.tabHost.revert(tab.id)
        }
      })
      return canRevert
    }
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

  function focusEditor() {
    focusedEditor()?.focusEditor?.()
  }

  function canFormat() {
    return focusedEditor()?.canFormat?.() ?? false
  }

  function format(scope: 'auto' | 'document' = 'auto') {
    return focusedEditor()?.format?.(scope) ?? Promise.resolve(false)
  }

  function canRunClipboardAction(action: 'copySelection' | 'cutSelection' | 'pasteClipboard') {
    const capability =
      action === 'copySelection'
        ? 'canCopySelection'
        : action === 'cutSelection'
          ? 'canCutSelection'
          : 'canPasteClipboard'
    const editor = focusedEditor()
    const canRun = editor?.[capability]
    return typeof canRun === 'function' ? canRun() : false
  }

  function runClipboardAction(action: 'copySelection' | 'cutSelection' | 'pasteClipboard') {
    return focusedEditor()?.[action]?.()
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
    if (ownsReveal()) focusedEditor()?.revealPosition?.(line, column, ownsReveal)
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

  function hasPendingEdits(): boolean {
    if (allPanes().some(pane => pane.hasPendingEdits?.())) return true
    return docs.tabHost.resources.list().some(hasPendingResourceWork)
  }

  async function saveTabs(tabIds: readonly string[]) {
    for (const id of tabIds) await flushTab(id)
    return docs.tabHost.saveTabs(tabIds)
  }

  async function discardTabs(tabIds: readonly string[]) {
    let discarded = false
    await docs.controller.discardDirty({
      async revert() {
        discarded = await docs.tabHost.discardTabs(tabIds)
      }
    })
    return discarded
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
  onCleanup(() => {
    serviceOwner.revoke()
    // The panes save their state to the sessions first.
    return Promise.resolve().then(() => docs.tabHost.clear())
  })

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
    canCopySelection: () => canRunClipboardAction('copySelection'),
    canCutSelection: () => canRunClipboardAction('cutSelection'),
    canPasteClipboard: () => canRunClipboardAction('pasteClipboard'),
    copySelection: () => runClipboardAction('copySelection'),
    cutSelection: () => runClipboardAction('cutSelection'),
    pasteClipboard: () => runClipboardAction('pasteClipboard'),
    flushTab,
    saveTabs,
    discardTabs,
    hasPendingEdits,
    focusEditor,
    revealPath,
    getActionGroups: () => focusedGroup()?.localActionGroups() ?? [],
    runEditorAction: (id: string) => focusedGroup()?.runEditorAction(id) ?? false,
    canRunEditorAction: (id: string) => focusedGroup()?.canRunEditorAction(id) ?? false,
    canUndo: () => focusedEditor()?.canUndo?.() ?? false,
    canRedo: () => focusedEditor()?.canRedo?.() ?? false,
    selectAll: () => focusedEditor()?.selectAll?.(),
    getHistoryController: () => focusedGroup()?.getHistoryController(),
    getFooterHints: () => focusedGroup()?.getFooterHints() ?? []
  }

  return {
    commands,
    /** External hosts admit a service/store replacement through this command. */
    configureActivation: synchronizeActivation,
    parseSourceJsonc: (source: string) => editorServices.parseJsonc!(source),
    tabHost,
    groups,
    tabs,
    focusedGroupId,
    splits,
    splitSizeStyle,
    canSplitGroup,
    isCurrentTab,
    isOpenTab,
    tabsNow: () => docs.groupStore.listTabs(),
    groupNow: (id: string) => docs.groupStore.getGroup(id),
    focusedGroupIdNow: () => docs.groupStore.getFocusedGroupId(),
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
