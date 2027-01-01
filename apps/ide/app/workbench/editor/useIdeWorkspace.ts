import { createMemo, createSignal, runWithOwner } from '@solidjs/signals'
import { isReadonlyResourcePath } from '../resources/resourceAccess'
import {
  WorkspaceController,
  hasUnsavedResourceChangesNow,
  type WorkspaceProjectIdentity
} from '@salplabs/ide-core/workspace'
import type { AnyEditorResource, DocumentResource } from '../resources/editorResources'
import type { DiscardedEdits } from '../resources/discardedEdits'
import { EditorGroupStore, type EditorDocumentInput, type EditorTabOpenOptions } from './ideGroups'
import { isSourceDocumentTab, type IdeTab, type IdeSourceDocumentTab } from './ideTabs'
import type { TabStateStore } from './tabState'
import { documentPathSuffix, sameDocumentPath } from './documentIdentity'
import { studioFileMoves, type PathMove } from '~/utils/studioFiles'
import { isEditableTab, TabHost } from './tabHost'
import {
  flushResourceWork,
  hasPendingResourceWork,
  hasTrackedResourceWork
} from '../resources/resourcePendingWork'
import { createGenerationGate } from '@salplabs/task-queue'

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
  const resources = tabHost.resources
  let historyVersion = 0
  const activationGate = createGenerationGate()
  const [historyRevision, setHistoryRevision] = createSignal(0)
  const [activationRevision, setActivationRevision] = createSignal(0)
  const changedHistory = () => {
    historyVersion++
    runWithOwner(null, () => setHistoryRevision(historyVersion))
  }
  type ActivationSnapshot = { controller: WorkspaceController; generation: number }
  type ActivationChange = { previous: ActivationSnapshot; current: ActivationSnapshot }
  const activationListeners = new Set<(event: ActivationChange) => void>()
  /** Canonical activation commands notify services before returning to callers. */
  function subscribeActivation(listener: (event: ActivationChange) => void): () => void {
    activationListeners.add(listener)
    return () => {
      activationListeners.delete(listener)
    }
  }
  function publishActivation(previous: ActivationSnapshot): void {
    const activationVersion = activationGate.bump()
    runWithOwner(null, () => setActivationRevision(activationVersion))
    const event = { previous, current: { controller, generation: controller.revision } }
    const errors: unknown[] = []
    for (const listener of [...activationListeners]) {
      try {
        listener(event)
      } catch (error) {
        errors.push(error)
      }
    }
    if (errors.length) throw new AggregateError(errors, 'Could not publish document activation')
  }
  const controllerPorts = {
    isReadonly: isReadonlyResourcePath,
    resources: () => resources.list(),
    flushResource: flushResourceWork,
    hasPendingResourceWork,
    historyChanged: changedHistory,
    getDocument: getResource,
    retainDocument(path: string, source: string) {
      return openInBackground({ path, content: source })
    },
    async readText(path: string) {
      const source = await resources.services.readExternalText?.(path)
      if (source === undefined) throw new Error(`Cannot read document: ${path}`)
      return source
    }
  }
  let controller = new WorkspaceController(controllerPorts)

  async function saveAll(prepare?: () => Promise<void>): Promise<void> {
    const owner = controller
    const operation = owner.captureOperation(() => controller === owner)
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

  const isUnsaved = (resource: AnyEditorResource) =>
    hasTrackedResourceWork(resource) || hasUnsavedResourceChangesNow(resource)

  /** Whether a file has unsaved changes, for commands. */
  function isDirtyNow(path: string): boolean {
    return resources.forPath(path).some(isUnsaved)
  }

  /** The unsaved file at `path`, or all unsaved files in that folder. Without a path, all. */
  function unsavedWithinNow(path?: string): AnyEditorResource[] {
    const files = path === undefined ? resources.list() : resources.within(path)
    // Each member of a collection is in the list itself.
    return files.filter(resource => resource.kind !== 'collection' && isUnsaved(resource))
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
      if (!dirty) void existing.load(content, true)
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
    tab.lifecycle?.release?.(tab, groups.listTabs())
    if (tab.kind === 'audio') {
      const { objectUrl } = tab
      if (!groups.listTabs().some(other => other.kind === 'audio' && other.objectUrl === objectUrl))
        URL.revokeObjectURL(objectUrl)
    }
    if (isSourceDocumentTab(tab) || tab.lifecycle?.editable)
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

  function openMedia(input: {
    path: string
    kind: 'audio'
    objectUrl: string
    mime: string
    preview?: boolean
    activate?: boolean
  }) {
    return openAndSync(() =>
      groups.openMediaInFocused(input.path, input.kind, input.objectUrl, input.mime, {
        preview: input.preview ?? true,
        activate: input.activate
      })
    )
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

  /**
   * Closes the tabs and documents of a file or folder that was deleted. Unsaved changes that aren't
   * in `discarded` keep theirs open, also when they are in another file that only such a tab has.
   */
  function closeDeleted(path: string, discarded?: DiscardedEdits): void {
    const isUndecided = (file: AnyEditorResource) => !discarded?.includes(file)
    for (const tab of groups.listTabs()) {
      if (documentPathSuffix(tab.path, path) === null || !isEditableTab(tab)) continue
      if ([...unsavedWithinNow(tab.path), ...tabHost.lostFiles(tab.id)].some(isUndecided)) continue
      closeTab(tab.id)
      void tabHost.close(tab.id)
    }
    for (const document of resources.documentsWithin(path))
      if (!unsavedWithinNow(document.path).some(isUndecided)) resources.drop(document.path)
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
    remapEach([[from, to], ...studioMoves])
  }

  function remapEach(moves: readonly PathMove[]) {
    for (const [source, target] of moves)
      tabHost.remapPaths(source, target, () => groups.remapPath(source, target))
  }

  /**
   * Move an external tab (vanilla resource or standalone file) onto its imported project path,
   * keeping its editor session and any unsaved edits. Returns whether a tab showed `from`.
   */
  function adoptExternalPath(from: string, to: string): boolean {
    const shown = groups.listTabs().some(tab => sameDocumentPath(tab.path, from))
    tabHost.remapPaths(
      from,
      to,
      () => {
        for (const tab of groups.listTabs()) {
          if (sameDocumentPath(tab.path, from)) {
            tab.readonly = false
          }
        }
        groups.remapPath(from, to)
      },
      true
    )
    remapEach(studioFileMoves(from, to, false))
    // Live overlays (unsaved text and binary edits) follow the tab, as a rename moves them.
    controller.sources.remap(from, to)
    return shown
  }

  async function clear() {
    const previous = { controller, generation: controller.revision }
    controller.reset()
    resources.retireServices()
    // Retire departing metadata before new services can configure documents.
    groups.clear()
    let activationError: unknown
    try {
      publishActivation(previous)
    } catch (error) {
      activationError = error
    }
    try {
      await tabHost.clear()
    } finally {
      tabState.clear()
    }
    if (activationError) throw activationError
  }

  /**
   * End this project activation: flush resources, close the controller, clear
   * registries, and install a fresh controller for the next project.
   */
  async function disposeActivation(nextProject?: WorkspaceProjectIdentity): Promise<void> {
    const previous = { controller, generation: controller.revision }
    const failures: unknown[] = []
    try {
      await controller.flush()
    } catch (error) {
      failures.push(error)
    }
    controller.close()
    groups.clear()
    try {
      await tabHost.clear()
    } catch (error) {
      failures.push(error)
    }
    tabState.clear()
    controller = new WorkspaceController(controllerPorts)
    // Reserve the new authored owner before activation listeners bind services.
    if (nextProject && failures.length === 0) controller.bindAuthoredProject(nextProject)
    resources.retireServices()
    try {
      publishActivation(previous)
    } catch (error) {
      failures.push(error)
    }
    changedHistory()
    if (failures.length === 1) throw failures[0]
    if (failures.length)
      throw new AggregateError(failures, 'Could not dispose workspace activation')
  }

  function hasUnsavedChangesNow(): boolean {
    return resources.list().some(isUnsaved)
  }

  return {
    get controller() {
      return controller
    },
    historyRevision,
    activationRevision,
    subscribeActivation,
    saveAll,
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
    showFile,
    updateMediaObjectUrl: groups.updateMediaObjectUrl.bind(groups),
    setActiveTab: groups.setActive.bind(groups),
    focusGroup: groups.focusGroup.bind(groups),
    pinFile: groups.pinFile.bind(groups),
    pinTab: groups.pinTab.bind(groups),
    unpinTab,
    getResource,
    isDirtyNow,
    unsavedWithinNow,
    hasUnsavedChangesNow,
    readResourceSource,
    splitRight: groups.splitRight.bind(groups),
    splitTabBeside: groups.splitTabBeside.bind(groups),
    canSplitTabBeside: groups.canSplitTabBeside.bind(groups),
    createGroupBeside: groups.createGroupBeside.bind(groups),
    canCreateGroupBeside: groups.canCreateGroupBeside.bind(groups),
    moveTab: groups.moveTab.bind(groups),
    remapPath,
    adoptExternalPath,
    clear,
    tabGroups: groups.tabGroups,
    snapshot: () => groups.snapshot(),
    groupStore: groups,
    tabHost
  }
}
