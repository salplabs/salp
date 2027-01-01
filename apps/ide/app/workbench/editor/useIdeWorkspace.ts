import { createMemo, createSignal, runWithOwner } from '@solidjs/signals'
import { isReadonlyResourcePath } from '../resources/resourceAccess'
import { WorkspaceController } from '@salplabs/ide-core/workspace'
import type { OpenedProject } from '@salplabs/ide-runtime/protocol'
import type { DocumentResource } from '../resources/editorResources'
import type { DiscardedEdits } from '../resources/discardedEdits'
import type { EditorServices } from '../resources/editorServices'
import { EditorGroupStore, type EditorDocumentInput, type EditorTabOpenOptions } from './ideGroups'
import type { IdeTab, IdeSourceDocumentTab } from './ideTabs'
import type { TabStateStore } from './tabState'
import { documentPathSuffix, sameDocumentPath } from './documentIdentity'
import { studioFileMoves } from '~/utils/studioFiles'
import { TabHost } from './tabHost'
import { editsFiles, followsFile } from './tabs'
import { flushResourceWork, hasRunningWorkNow } from '../resources/resourcePendingWork'
import { isUnsavedNow, type UnsavedScope } from './unsavedWork'

/** The open project, or the files without one. */
export type ProjectController = WorkspaceController<OpenedProject>

export type IdeWorkspaceOptions = {
  tabState?: TabStateStore
  tabHost?: TabHost
}

/**
 * Opens and closes files and their tabs. The registry (`resources`) owns the files, `groupStore`
 * the tabs and their order, and `tabHost` the editors of the tabs.
 */
export function useIdeWorkspace(initial?: EditorDocumentInput[], options?: IdeWorkspaceOptions) {
  const groups = new EditorGroupStore({
    sourcePaths: tab => tabHost.sourcePaths(tab),
    isDirtyNow: id => tabHost.isDirtyNow(id)
  })
  const tabHost = options?.tabHost ?? new TabHost({ state: options?.tabState })
  tabHost.configureTabs(
    () => groups.listTabs(),
    id => {
      groups.pinTab(id)
    }
  )
  const tabState = tabHost.state
  const { resources, unsavedWork } = tabHost
  let historyVersion = 0
  const [historyRevision, setHistoryRevision] = createSignal(0)
  const [activationRevision, setActivationRevision] = createSignal(0)
  const changedHistory = () => {
    historyVersion++
    runWithOwner(null, () => setHistoryRevision(historyVersion))
  }
  const activationListeners = new Set<() => void>()
  /**
   * Calls `listener` when the open project ends, before its documents close, and when another one or
   * none takes its place.
   */
  function subscribeActivation(listener: () => void): () => void {
    activationListeners.add(listener)
    return () => {
      activationListeners.delete(listener)
    }
  }
  function notifyActivation(): void {
    const errors: unknown[] = []
    for (const listener of [...activationListeners]) {
      try {
        listener()
      } catch (error) {
        errors.push(error)
      }
    }
    if (errors.length) throw new AggregateError(errors, 'Could not change the open project')
  }
  const controllerPorts = {
    isReadonly: isReadonlyResourcePath,
    resources: () => resources.list(),
    flushResource: flushResourceWork,
    hasPendingResourceWork: hasRunningWorkNow,
    historyChanged: changedHistory,
    getDocument: getResource,
    retainDocument(path: string, source: string) {
      return openInBackground({ path, content: source })
    },
    readText: (path: string) => resources.services.readExternalText(path)
  }
  let controller = new WorkspaceController<OpenedProject>(controllerPorts)
  let createServices: ((controller: ProjectController) => EditorServices) | undefined

  /** Every project gets its own services, and the files without a project get theirs. */
  function provideServices(create: (controller: ProjectController) => EditorServices): void {
    createServices = create
    resources.bindServices(create(controller))
  }

  async function saveAll(prepare?: () => Promise<void>): Promise<void> {
    const owner = controller
    const operation = owner.captureOperation()
    await owner.saveAll({
      prepare,
      persist: () => resources.saveAll(operation.assertCurrent)
    })
  }

  function getResource(path: string): DocumentResource | undefined {
    return resources.documentAt(path)
  }

  /** Read the live source only after any canonical project load has settled. */
  async function readResourceSource(path: string): Promise<string | undefined> {
    const resource = getResource(path)
    if (!resource) return undefined
    await resource.flush()
    return resource.snapshot().source
  }

  /** Whether a file has unsaved changes, for commands. */
  function isDirtyNow(path: string): boolean {
    return resources.forPath(path).some(isUnsavedNow)
  }

  /** The caller releases the handle once a tab shows the document, or keeps the document. */
  function openDocument({ path, content, dirty, baseline, readonly }: EditorDocumentInput) {
    const existing = getResource(path)
    const handle = resources.acquireDocument(path, {
      initialSource: content,
      initialDisk: baseline,
      initialDirty: dirty,
      isReadonly: readonly
    })
    if (
      existing &&
      content !== undefined &&
      !isDirtyNow(path) &&
      existing.snapshot().source !== content
    ) {
      // A studio can have the file already, and still be reading it.
      const disk = existing.diskBaseline()
      if (!dirty) void existing.load(content)
      else if (baseline === undefined || baseline === disk)
        void existing.commit(content, { allowInvalid: true })
      // The save compares the file with the version that the draft was made from.
      else void existing.restoreDraft(content, baseline, disk === undefined ? baseline : disk)
    }
    return handle
  }

  const groupList = createMemo(() => groups.read().groups)
  const tabList = createMemo(() => groups.read().tabs)
  const focusedGroupId = createMemo(() => groups.read().focusedGroupId)
  const activeTab = createMemo(() => {
    const state = groups.read()
    const active = state.groups.find(group => group.id === state.focusedGroupId)?.activeTabId
    return state.tabs.find(tab => tab.id === active) ?? null
  })

  if (initial) for (const input of initial) open(input)

  function releaseTab(tab: IdeTab): void {
    if (editsFiles(tab))
      for (const path of tabHost.ownedPaths(tab)) {
        if (groups.referencesPath(path)) continue
        resources.drop(path)
        // Saved bytes can be read from disk again.
        controller.sources.invalidate(path)
      }
  }

  function openAndSync<T extends { replaced: IdeTab[] }>(open: () => T): T {
    const result = open()
    for (const tab of result.replaced) releaseTab(tab)
    return result
  }

  function open(input: EditorDocumentInput) {
    const { path, readonly, activate } = input
    const preview = input.dirty ? false : (input.preview ?? true)
    if (activate !== false && input.reuseAcrossGroups !== false) {
      const existingId = groups.tabGroups.activatePath(path, 'file', { groupedOnly: true })
      const existing = existingId ? groups.getTab(existingId) : undefined
      if (existing?.kind === 'file') {
        if (input.preview === false || input.dirty) groups.pinTab(existing.id)
        return { active: getResource(existing.path)!, tab: existing }
      }
    }
    const handle = openDocument(input)
    try {
      const { tab } = openAndSync(() =>
        groups.openFileInFocused(path, { preview, activate, readonly })
      )
      return { active: handle.resource, tab }
    } finally {
      handle.release()
    }
  }

  /**
   * Opens a file without a tab, such as for an edit of several files. It stays open until its first
   * tab closes, or the file itself.
   */
  function openInBackground(input: EditorDocumentInput): DocumentResource {
    const handle = openDocument(input)
    resources.keep(handle.resource)
    handle.release()
    return handle.resource
  }

  function openDiff(input: {
    path: string
    originalPath?: string | null
    patch: string
    original?: string | null
    modified?: string | null
    texture?: import('@salplabs/ide-runtime/protocol').GitTextureDiff | null
    staged: boolean
    title?: string
  }) {
    return openAndSync(() =>
      groups.openDiffInFocused(input.path, input.patch, {
        originalPath: input.originalPath,
        original: input.original,
        modified: input.modified,
        texture: input.texture,
        staged: input.staged,
        title: input.title
      })
    )
  }

  function openEditorTab<T extends IdeTab & { path: string }>(
    candidate: T,
    reuse?: ((tab: T) => void) | ((tab: T) => boolean),
    options?: EditorTabOpenOptions & { preserveViewIdentity?: boolean }
  ) {
    return openAndSync(() => groups.openEditorInFocused(candidate, reuse, options))
  }

  function openMedia({
    path,
    ...options
  }: { path: string; preview?: boolean } & EditorTabOpenOptions) {
    return openAndSync(() => groups.openMediaInFocused(path, options))
  }

  function openAgentThread(input: { threadId: string; title: string }) {
    return openAndSync(() => groups.openAgentInFocused(input.threadId, input.title))
  }

  function openFeatureStudio() {
    return openAndSync(() => groups.openFeatureStudioInFocused())
  }

  function openAgentReview(input: { threadId: string; file: string }) {
    return openAndSync(() => groups.openAgentReviewInFocused(input.threadId, input.file))
  }

  function closeAgentThread(threadId: string) {
    for (const tab of [...groups.listTabs()]) {
      if ((tab.kind === 'agent' || tab.kind === 'agent-review') && tab.threadId === threadId)
        closeTab(tab.id)
    }
  }

  /** Let a feature create its own view over a canonical source document. */
  function openSourceEditor<T extends IdeSourceDocumentTab>(
    input: EditorDocumentInput,
    createTab: (document: DocumentResource) => T
  ) {
    const handle = openDocument(input)
    try {
      return groups.openSourceEditorInFocused(createTab(handle.resource), {
        reuseAcrossGroups: input.reuseAcrossGroups,
        activate: input.activate
      })
    } finally {
      handle.release()
    }
  }

  function closeTab(tabId: string): IdeTab | null {
    const tab = groups.closeTab(tabId)
    if (!tab) return null
    tabState.remove(tab.id)
    releaseTab(tab)
    return tab
  }

  /** The old paths of files and folders that were moved or deleted, oldest first. */
  const goneFrom: string[] = []

  /** Returns whether the file is still at this path, also if no editor has it open yet. */
  function captureLocation(path: string): () => boolean {
    const known = goneFrom.length
    return () => !goneFrom.slice(known).some(from => documentPathSuffix(path, from) !== null)
  }

  /**
   * Closes the tabs and documents of a file or folder that was deleted. Unsaved changes that aren't
   * in `discarded` keep theirs open, also when they are in another file that only such a tab has.
   */
  function closeDeleted(path: string, discarded?: DiscardedEdits): void {
    goneFrom.push(path)
    const isUndecided = (scope: UnsavedScope) =>
      unsavedWork.filesNow(scope).some(file => !discarded?.includes(file))
    for (const tab of groups.listTabs()) {
      if (documentPathSuffix(tab.path, path) === null || !followsFile(tab)) continue
      if (isUndecided({ paths: [tab.path] }) || isUndecided({ tabs: [tab.id] })) continue
      closeTab(tab.id)
      void tabHost.close(tab.id)
    }
    for (const document of resources.documentsWithin(path))
      if (!isUndecided({ paths: [document.path] })) resources.drop(document.path)
  }

  /** Goes to a tab that shows the file, preferably as text. Returns false if there is none. */
  function showFile(path: string): boolean {
    const found = groups.findTabByPath(path) ?? groups.findSourceOwner(path)
    if (found) groups.setActive(found.group.id, found.tab.id)
    return !!found
  }

  function unpinTab(tabId: string) {
    // A dirty editor must never become replaceable while it owns unsaved
    // state. TabHost applies the same rule when dirty state first changes.
    if (tabHost.isDirtyNow(tabId)) {
      groups.pinTab(tabId)
      return
    }
    groups.unpinTab(tabId)
  }

  /** `studioMoves` are the studio files that moved with it. */
  function remapPath(from: string, to: string, studioMoves = studioFileMoves(from, to, false)) {
    move(from, to)
    for (const [source, target] of studioMoves) move(source, target)
  }

  const tabsAt = (path: string) => groups.listTabs().filter(tab => sameDocumentPath(tab.path, path))

  /** The open resources, the tabs and the unsaved bytes that previews and builds read. */
  function move(from: string, to: string, adoptReadonly = false) {
    goneFrom.push(from)
    const remapTabs = () => {
      if (adoptReadonly) for (const tab of tabsAt(from)) tab.readonly = false
      groups.remapPath(from, to)
    }
    tabHost.remapPaths(from, to, remapTabs, adoptReadonly)
    controller.sources.remap(from, to)
  }

  /**
   * Move an external tab (vanilla resource or standalone file) onto its imported project path,
   * keeping its editor session and any unsaved edits. Returns whether a tab showed `from`.
   */
  function adoptExternalPath(from: string, to: string): boolean {
    const isShown = tabsAt(from).length > 0
    move(from, to, true)
    for (const [source, target] of studioFileMoves(from, to, false)) move(source, target)
    return isShown
  }

  /** `disposeActivation` has closed the previous project. Files opened since then stay open. */
  function startProject(project: OpenedProject | null): void {
    controller.close()
    controller = new WorkspaceController(controllerPorts, project)
    if (createServices) resources.bindServices(createServices(controller))
    runWithOwner(null, () => setActivationRevision(previous => previous + 1))
    changedHistory()
    notifyActivation()
  }

  /** Stops all work of the open project, or of the files without one. They are still open. */
  function endProject(): void {
    if (controller.signal.aborted) return
    controller.end()
    notifyActivation()
  }

  /**
   * Ends the open project and closes its documents and tabs, once they have finished. Afterwards no
   * project is open, even if this fails.
   */
  async function disposeActivation(): Promise<void> {
    const failures: unknown[] = []
    const attempt = async (step: () => void | Promise<void>) => {
      try {
        await step()
      } catch (error) {
        failures.push(error)
      }
    }
    await attempt(endProject)
    await attempt(() => controller.flush())
    controller.close()
    groups.clear()
    await attempt(() => tabHost.clear())
    tabState.clear()
    resources.retireServices()
    await attempt(() => startProject(null))
    if (failures.length === 1) throw failures[0]
    if (failures.length)
      throw new AggregateError(failures, 'Could not dispose workspace activation')
  }

  return {
    get controller() {
      return controller
    },
    historyRevision,
    activationRevision,
    subscribeActivation,
    provideServices,
    saveAll,
    startProject,
    endProject,
    disposeActivation,
    /** General-purpose state API for UI associated with a tab. */
    tabState,
    resources,
    dirtyCount: resources.unsavedCount,
    groups: groupList,
    tabs: tabList,
    focusedGroupId,
    activeTab,
    open,
    openInBackground,
    openDiff,
    openMedia,
    openEditorTab,
    openAgentThread,
    openAgentReview,
    openFeatureStudio,
    closeAgentThread,
    openSourceEditor,
    closeTab,
    closeDeleted,
    captureLocation,
    showFile,
    setActiveTab: groups.setActive.bind(groups),
    focusGroup: groups.focusGroup.bind(groups),
    pinFile: groups.pinFile.bind(groups),
    pinTab: groups.pinTab.bind(groups),
    unpinTab,
    getResource,
    isDirtyNow,
    unsavedWork,
    readResourceSource,
    splitRight: groups.splitRight.bind(groups),
    splitTabBeside: groups.splitTabBeside.bind(groups),
    canSplitTabBeside: groups.canSplitTabBeside.bind(groups),
    createGroupBeside: groups.createGroupBeside.bind(groups),
    canCreateGroupBeside: groups.canCreateGroupBeside.bind(groups),
    moveTab: groups.moveTab.bind(groups),
    remapPath,
    adoptExternalPath,
    tabGroups: groups.tabGroups,
    snapshot: () => groups.snapshot(),
    groupStore: groups,
    tabHost
  }
}
