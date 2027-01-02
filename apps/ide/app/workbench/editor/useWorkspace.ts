import { createMemo, createSignal, runWithOwner } from '@solidjs/signals'
import { createActiveProject } from '~/project/activeProject'
import { WorkspaceController, WorkspaceMove, type PathMove } from '@salplabs/ide-core/workspace'
import type { OpenedProject } from '@salplabs/ide-runtime/protocol'
import type { DocumentResource } from '~/workbench/resources/editorResources'
import type { DiscardedEdits } from '~/workbench/resources/discardedEdits'
import type { EditorServices } from '~/workbench/resources/editorServices'
import {
  EditorGroupStore,
  type EditorDocumentInput,
  type EditorTabOpenOptions
} from '~/workbench/tabs/editorGroups'
import { createAgentReviewTab, createAgentTab } from '~/workbench/agent/agentContracts'
import {
  createFileTab,
  createDiffTab,
  createMediaTab,
  type EditorTab,
  type SourceDocumentTab
} from '~/workbench/tabs/editorTabs'
import { documentPathSuffix, sameDocumentPath } from './documentIdentity'
import { RecentFiles } from './recentFiles'
import { browserStorage } from '~/shared/persistentStorage'
import { studioFileMoves } from './studioFiles'
import type { TabHost } from './tabHost'
import { flushResourceWork, hasRunningWorkNow } from '~/workbench/resources/resourcePendingWork'
import { isUnsavedNow, type UnsavedScope } from '~/workbench/recovery/unsavedWork'

/** The open project, or the files without one. */
export type ProjectController = WorkspaceController<OpenedProject>

export type EditorDocuments = Omit<
  ReturnType<typeof createEditorWorkspace>['documents'],
  'startProject' | 'disposeActivation'
>

/**
 * Opens and closes files and their tabs. The registry (`resources`) owns the files, `groupStore`
 * the tabs and their order, and `tabHost` the editors of the tabs.
 */
export function createEditorWorkspace(tabHost: TabHost, releaseFiles?: (opening: boolean) => void) {
  const { editors } = tabHost
  const groups = new EditorGroupStore(editors.tabs, tabHost)
  tabHost.configureTabs(groups)
  const tabState = tabHost.state
  const { resources, unsavedWork } = tabHost
  let historyVersion = 0
  const [historyRevision, setHistoryRevision] = createSignal(0)
  const changedHistory = () => {
    historyVersion++
    runWithOwner(null, () => setHistoryRevision(historyVersion))
  }
  const controllerPorts = {
    isReadonly: resources.isReadonly,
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
  let createServices: ((controller: ProjectController) => EditorServices) | undefined
  const activeProject = createActiveProject({
    createController: project => new WorkspaceController(controllerPorts, project),
    readResourceSource,
    closeEditors: () => tabHost.clear(),
    releaseFiles
  })
  activeProject.onEnd(() => {
    const { controller } = activeProject
    if (controller.signal.aborted) return
    if (createServices) resources.bindServices(createServices(controller))
    changedHistory()
  })

  const recentFiles = new RecentFiles(browserStorage())
  activeProject.subscribeProjectChange((_, project) =>
    recentFiles.openProject(project?.locationKey ?? null)
  )

  resources.onFileClosed = path => activeProject.controller.sources.invalidate(path)

  /** Every project gets its own services, and the files without a project get theirs. */
  function provideServices(create: (controller: ProjectController) => EditorServices): void {
    createServices = create
    resources.bindServices(create(activeProject.controller))
  }

  async function saveAll(prepare?: () => Promise<void>): Promise<void> {
    const owner = activeProject.controller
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
      const { tab } = groups.openTab(createFileTab({ path, preview, readonly }), undefined, {
        activate
      })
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
    return resources.openInBackground(openDocument(input))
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
    return groups.openTab(createDiffTab(input))
  }

  function openEditorTab<T extends EditorTab & { path: string }>(
    candidate: T,
    reuse?: ((tab: T) => void) | ((tab: T) => boolean),
    options?: EditorTabOpenOptions & { preserveViewIdentity?: boolean }
  ) {
    return groups.openTab(candidate, reuse, options)
  }

  function openMedia({
    path,
    ...options
  }: { path: string; preview?: boolean } & EditorTabOpenOptions) {
    return groups.openTab(createMediaTab({ path, preview: options.preview }), undefined, options)
  }

  function openAgentThread(input: { threadId: string; title: string }) {
    return groups.openTab(createAgentTab(input))
  }

  function openAgentReview(input: { threadId: string; file: string }) {
    return groups.openTab(createAgentReviewTab(input))
  }

  function closeAgentThread(threadId: string) {
    for (const tab of [...groups.listTabs()]) {
      if ((tab.kind === 'agent' || tab.kind === 'agent-review') && tab.threadId === threadId)
        closeTab(tab.id)
    }
  }

  /** Let a feature create its own view over a canonical source document. */
  function openSourceEditor<T extends SourceDocumentTab>(
    input: EditorDocumentInput,
    createTab: (document: DocumentResource) => T
  ) {
    const handle = openDocument(input)
    try {
      return groups.openTab(createTab(handle.resource), undefined, {
        source: input.reuseAcrossGroups === false ? 'focused' : 'workspace',
        activate: input.activate
      })
    } finally {
      handle.release()
    }
  }

  function closeTab(tabId: string, discarded?: DiscardedEdits): Promise<void> {
    if (discarded) resources.discardOnRelease(unsavedWork.filesNow({ tabs: [tabId] }), discarded)
    const tab = groups.closeTab(tabId)
    if (tab) tabState.remove(tab.id)
    return tabHost.whenClosed(tabId)
  }

  /** Keep edits to a deleted file visible until the user decides what to do with them. */
  function closeDeleted(path: string, discarded?: DiscardedEdits): void {
    resources.removed(path)
    recentFiles.remove(path)
    const isUndecided = (scope: UnsavedScope) =>
      unsavedWork.filesNow(scope).some(file => !discarded?.includes(file))
    for (const tab of groups.listTabs()) {
      if (documentPathSuffix(tab.path, path) === null || !editors.tabs.followsFile(tab)) continue
      if (isUndecided({ paths: [tab.path] })) continue
      // Give other documents their own tabs before releasing their only editor.
      const lost = unsavedWork
        .filesNow({ tabs: [tab.id] })
        .filter(file => !discarded?.includes(file))
      for (const file of lost) {
        const other = file.sourcePaths?.[0]
        if (other && documentPathSuffix(other, path) === null && getResource(other) === file)
          open({ path: other, preview: false, activate: false })
      }
      if (lost.length && isUndecided({ tabs: [tab.id] })) continue
      closeTab(tab.id, discarded)
    }
    for (const document of resources.documentsWithin(path))
      if (!isUndecided({ paths: [document.path] })) {
        if (discarded) resources.discardOnRelease([document], discarded)
        resources.releaseBackground(document)
      }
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

  const moveListeners = new Set<(move: WorkspaceMove) => void>()
  /** Reports each renamed file or folder after the open files and tabs have moved. */
  function subscribeMoves(listener: (move: WorkspaceMove) => void): () => void {
    moveListeners.add(listener)
    return () => void moveListeners.delete(listener)
  }

  function remapPath(
    from: string,
    to: string,
    companions: readonly PathMove[] = studioFileMoves(from, to, false),
    adoptReadonly = false
  ) {
    const move = new WorkspaceMove(from, to, companions, adoptReadonly)
    const { controller } = activeProject
    const errors: unknown[] = []
    function update(run: () => void) {
      if (activeProject.controller !== controller) return
      try {
        run()
      } catch (error) {
        errors.push(error)
      }
    }
    let drafts: PathMove[] = []
    // Adoption can still fail its destination check. Disk moves already reserved the target.
    if (adoptReadonly) resources.moveFiles(move)
    else update(() => resources.moveFiles(move))
    update(() => groups.remapPath(move))
    update(() => tabHost.refreshSessionIdentities(adoptReadonly))
    update(() => tabState.movePlaces(move))
    update(() => {
      drafts = controller.sources.remap(move)
    })
    update(() => recentFiles.move(move))
    for (const listener of moveListeners) update(() => listener(move))
    return { drafts, errors }
  }

  /**
   * Move an external tab (vanilla resource or standalone file) onto its imported project path,
   * keeping its editor session and any unsaved edits. Returns whether a tab showed `from`.
   */
  function adoptExternalPath(from: string, to: string): boolean {
    const isShown = groups.listTabs().some(tab => sameDocumentPath(tab.path, from))
    const { errors } = remapPath(from, to, undefined, true)
    if (errors.length) throw errors[0]
    return isShown
  }

  const documents = {
    editors,
    get controller() {
      return activeProject.controller
    },
    controllerForIntake: activeProject.controllerForIntake,
    historyRevision,
    activationRevision: activeProject.activationRevision,
    subscribeActivation: activeProject.onEnd,
    provideServices,
    saveAll,
    startProject: activeProject.startProject,
    disposeActivation: activeProject.disposeActivation,
    /** General-purpose state API for UI associated with a tab. */
    tabState,
    resources,
    dirtyCount: resources.unsavedCount,
    groups: groupList,
    tabs: tabList,
    focusedGroupId,
    activeTab,
    recentFiles,
    open,
    openInBackground,
    openDiff,
    openMedia,
    openEditorTab,
    openAgentThread,
    openAgentReview,
    closeAgentThread,
    openSourceEditor,
    closeTab,
    closeDeleted,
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
    subscribeMoves,
    adoptExternalPath,
    tabGroups: groups.tabGroups,
    snapshot: () => groups.snapshot(),
    groupStore: groups,
    tabHost
  }
  return { documents, activeProject }
}
