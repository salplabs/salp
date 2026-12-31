import { createMemo, createSignal, runWithOwner } from '@solidjs/signals'
import { isReadonlyResourcePath } from '../resources/resourceAccess'
import { materializeJson } from '@salplabs/protocol'
import {
  WorkspaceController,
  hasUnsavedResourceChanges,
  type WorkspaceProjectIdentity
} from '@salplabs/ide-core/workspace'
import {
  createProjectDocumentResource,
  type DocumentResource,
  type ProjectResourceServices
} from '../resources/editorResources'
import {
  EditorGroupStore,
  type CloseTabResult,
  type EditorDocument,
  type EditorDocumentInput,
  type EditorTabOpenOptions
} from './ideGroups'
import { isSourceDocumentTab, type IdeTab, type IdeSourceDocumentTab } from './ideTabs'
import type { TabStateStore } from './tabState'
import { documentPathSuffix, normalizeDocumentPath, sameDocumentPath } from './documentIdentity'
import { languageFromPath } from '../codeEditor/editorLanguage'
import { isJsonDocumentPath } from '../lsp/documentPathKinds'
import { TabHost } from './tabHost'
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

function createDocumentId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID()
  }
  return `document-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`
}

/**
 * Workspace document resources + VS Code-style editor groups.
 * `open` ensures a resource and opens/activates a file tab in the focused group.
 */
export function useIdeWorkspace(initial?: EditorDocumentInput[], options?: IdeWorkspaceOptions) {
  const groups = new EditorGroupStore({
    sourcePaths: tab => tabHost.sourcePaths(tab),
    isDirty: id => tabHost.isDirty(id)
  })
  let documentServices: Partial<ProjectResourceServices> = {}
  const tabHost =
    options?.tabHost ??
    new TabHost({
      state: options?.tabState,
      services: documentServices
    })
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
      openInBackground({ path, content: source, preview: false })
      return getResource(path)!
    },
    async readText(path: string) {
      const source = await documentServices.readExternalText?.(path)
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

  function listDocuments(): EditorDocument[] {
    return groups.listDocuments()
  }

  function getDocument(id: string): EditorDocument | undefined {
    return groups.getDocument(id)
  }

  function getDocumentByPath(path: string): EditorDocument | undefined {
    return groups.getDocumentByPath(path)
  }

  function getResource(path: string): DocumentResource<unknown> | undefined {
    return resources
      .forPath(path)
      .find((resource): resource is DocumentResource<unknown> => resource.kind === 'document')
  }

  /** Read the live source only after any canonical project load has settled. */
  async function readResourceSource(path: string): Promise<string | undefined> {
    const resource = getResource(path)
    if (!resource) return undefined
    await resource.flush()
    return resource.snapshot().source
  }

  function hasDirtyResource(path: string): boolean {
    return resources
      .forPath(path)
      .some(resource => hasTrackedResourceWork(resource) || hasUnsavedResourceChanges(resource))
  }

  function configureDocuments(
    services: Pick<
      ProjectResourceServices,
      'previewEdit' | 'publishOverlay' | 'parseJsonc' | 'saveText' | 'readExternalText'
    >
  ): void {
    Object.assign(documentServices, services)
    if (!services.parseJsonc) return
    // Documents may be opened before the project parser is bound. Reparse the
    // resource's current source without resetting its history or clean pointer.
    for (const document of listDocuments()) {
      if (!isJsonDocumentPath(document.path)) continue
      const resource = getResource(document.path)
      if (resource) void resource.load(resource.snapshot().source, false)
    }
  }

  function openDocument(input: EditorDocumentInput, activate = true): EditorDocument {
    const existing = getDocumentByPath(input.path)
    if (existing) {
      if (activate) groups.setActiveDocument(existing.id)
      return existing
    }

    const id = input.id ?? createDocumentId()
    const documentRef: { current?: EditorDocument } = {}
    const resourcePath = () => documentRef.current?.path ?? input.path
    const parser = () => (isJsonDocumentPath(resourcePath()) ? 'json' : 'text')
    const identity = () => `document:${parser()}:${normalizeDocumentPath(resourcePath())}`
    const document: EditorDocument = {
      id,
      path: input.path,
      language: input.language ?? languageFromPath(input.path),
      isSameDocument: path => sameDocumentPath(documentRef.current?.path ?? input.path, path)
    }
    documentRef.current = document
    groups.registerDocument(document, activate)
    const ownedServices = documentServices
    const resource = tabHost.retainDocumentResource(id, identity(), () =>
      createProjectDocumentResource<unknown>({
        identity: identity(),
        readonly: () => input.readonly === true,
        initialSource: input.content,
        initialDirty: input.dirty ?? false,
        // Editors hold, edit, clone and freeze documents: decode the parser's
        // lazy view into plain values once.
        parse: async source =>
          parser() === 'json'
            ? ownedServices.parseJsonc
              ? materializeJson(await ownedServices.parseJsonc(source))
              : JSON.parse(source)
            : source,
        path: resourcePath,
        services: ownedServices
      })
    ) as DocumentResource<unknown>
    if (!hasDirtyResource(input.path) && resource.snapshot().source !== input.content) {
      // A visual session may have created this resource before the document
      // metadata existed. Hydrate it without making the workspace its owner.
      void resource.load(input.content, true)
    }
    return document
  }

  function closeDocument(id: string): void {
    tabHost.releaseDocumentResource(id)
    groups.removeDocument(id)
  }

  function setActiveDocument(id: string): void {
    groups.setActiveDocument(id)
  }

  function getActiveDocument(): EditorDocument | undefined {
    return groups.getActiveDocument()
  }

  function remapDocuments(from: string, to: string): void {
    for (const document of listDocuments()) {
      const suffix = documentPathSuffix(document.path, from)
      if (suffix === null) continue
      document.path = suffix === '' ? to : `${to}${suffix}`
      document.language = languageFromPath(document.path)
    }
  }

  if (initial) {
    for (const item of initial) openDocument(item, item.activate !== false)
  }

  const files = createMemo(() => groups.read().documents)
  const activeId = createMemo(() => groups.read().activeDocumentId)
  const groupList = createMemo(() => groups.read().groups)
  const tabList = createMemo(() => groups.read().tabs)
  const focusedGroupId = createMemo(() => groups.read().focusedGroupId)
  const activeTab = createMemo(() => {
    const state = groups.read()
    const active = state.groups.find(group => group.id === state.focusedGroupId)?.activeTabId
    return state.tabs.find(tab => tab.id === active) ?? null
  })
  let savingDraft: readonly string[] = []
  const [savingIds, publishSaving] = createSignal<string[]>([])
  function writeSaving(next: typeof savingDraft): void {
    savingDraft = next
    runWithOwner(null, () => publishSaving([...next]))
  }
  const beginTabSaving = (state: readonly string[], id: string) =>
    state.includes(id) ? state : [...state, id]
  const finishTabSaving = (state: readonly string[], id: string) =>
    state.includes(id) ? state.filter(entry => entry !== id) : state
  const isTabSaving = (state: readonly string[], id: string) => state.includes(id)

  // Seed tabs for any initial documents.
  if (initial?.length) {
    for (const item of initial) {
      const doc = getDocumentByPath(item.path)
      if (doc) {
        groups.openFileInFocused(doc.path, doc.id, {
          preview: item.dirty ? false : (item.preview ?? true),
          activate: item.activate
        })
      }
    }
  }

  function releaseReplacedTabs(replacedTabs: IdeTab[], collectOrphans = false): EditorDocument[] {
    const orphaned: EditorDocument[] = []
    for (const replaced of replacedTabs) {
      replaced.lifecycle?.release?.(replaced, groups.listTabs())
      if (replaced.kind === 'audio') {
        if (
          !groups
            .listTabs()
            .some(tab => tab.kind === 'audio' && tab.objectUrl === replaced.objectUrl)
        )
          URL.revokeObjectURL(replaced.objectUrl)
        continue
      }
      if (
        replaced.kind !== 'file' ||
        groups.referencesDocument(replaced.documentId) ||
        groups.referencesPath(replaced.path)
      )
        continue
      const document = getDocument(replaced.documentId)
      if (document && collectOrphans) orphaned.push(document)
      closeDocument(replaced.documentId)
      writeSaving(finishTabSaving(savingDraft, replaced.documentId))
    }
    return orphaned
  }

  function openAndSync<T extends { replaced: IdeTab[] }>(open: () => T, releaseReplaced = true): T {
    const result = open()
    if (releaseReplaced) releaseReplacedTabs(result.replaced)
    return result
  }

  function open(input: EditorDocumentInput) {
    if (input.activate !== false && input.reuseAcrossGroups !== false) {
      const existingId = groups.tabGroups.activatePath(input.path, 'file', { groupedOnly: true })
      const existing = existingId ? groups.getTab(existingId) : undefined
      if (existing?.kind === 'file') {
        if (input.preview === false || input.dirty) groups.pinTab(existing.id)
        const document = getDocument(existing.documentId)!
        return { active: document, tab: existing, replaced: [], replacedTabs: [] }
      }
    }
    const asPreview = input.dirty ? false : (input.preview ?? true)
    const doc = openDocument(input, input.activate !== false)
    const result = groups.openFileInFocused(doc.path, doc.id, {
      preview: asPreview,
      activate: input.activate,
      readonly: input.readonly
    })

    const orphanedDocs = releaseReplacedTabs(result.replaced, true)

    return {
      active: getDocument(doc.id) ?? doc,
      tab: result.tab,
      replaced: orphanedDocs,
      replacedTabs: result.replaced
    }
  }

  /**
   * Materialize a document resource without creating a text-editor tab.
   *
   * Visual editors use this for their shared save/build source. Opening a file
   * tab here is surprising (even if it is restored in the background) and can
   * replace a preview tab during the same render cycle.
   */
  function openInBackground(input: EditorDocumentInput) {
    const focusedTab = groups.getActiveTab(groups.getFocusedGroupId())
    // A visual tab may materialize its own text source. Other background
    // sources (for example multi-file replace) must not steal document focus.
    const activate =
      input.activate !== false && !!focusedTab && sameDocumentPath(focusedTab.path, input.path)
    return openDocument(input, activate)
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
    createTab: (document: EditorDocument) => T
  ) {
    const document = openDocument(input, input.activate !== false)
    return groups.openSourceEditorInFocused(createTab(document), {
      reuseAcrossGroups: input.reuseAcrossGroups,
      activate: input.activate
    })
  }

  function updateMediaObjectUrl(path: string, objectUrl: string): boolean {
    const updated = groups.updateMediaObjectUrl(path, objectUrl)
    return updated
  }

  function clearTabViewState(tab: IdeTab) {
    tabState.remove(tab.id)
  }

  function closeTab(tabId: string): CloseTabResult | null {
    const result = groups.closeTab(tabId)
    if (!result) {
      return null
    }
    clearTabViewState(result.tab)
    result.tab.lifecycle?.release?.(result.tab, groups.listTabs())
    if (result.tab.kind === 'audio') {
      const objectUrl = result.tab.objectUrl
      if (!groups.listTabs().some(tab => tab.kind === 'audio' && tab.objectUrl === objectUrl))
        URL.revokeObjectURL(objectUrl)
    }
    // A dormant studio has no session handles yet, but still represents its
    // canonical primary and secondary sources. Release only after the last view.
    if (isSourceDocumentTab(result.tab) || result.tab.lifecycle?.editable) {
      for (const path of tabHost.ownedPaths(result.tab)) {
        if (groups.referencesPath(path)) continue
        const background = getDocumentByPath(path)
        if (background && !groups.referencesDocument(background.id)) {
          closeDocument(background.id)
          writeSaving(finishTabSaving(savingDraft, background.id))
        }
      }
    }
    // Keep document activeId pointing at a remaining resource when possible.
    const focusedTab = groups.getActiveTab()
    if (isSourceDocumentTab(focusedTab)) {
      setActiveDocument(focusedTab.documentId)
    }
    return result
  }

  /** Close a document and every tab that references it. */
  function close(documentId: string) {
    groups.closeDocument(documentId)
    closeDocument(documentId)
    writeSaving(finishTabSaving(savingDraft, documentId))
    const focusedTab = groups.getActiveTab()
    if (isSourceDocumentTab(focusedTab) && getDocument(focusedTab.documentId)) {
      setActiveDocument(focusedTab.documentId)
    }
  }

  function setActive(documentId: string) {
    setActiveDocument(documentId)
    const doc = getDocument(documentId)
    if (!doc) {
      return
    }
    const found = groups.findTabByPath(doc.path)
    if (found) {
      groups.setActive(found.group.id, found.tab.id)
    } else {
      const sourceOwner = groups.findSourceOwner(doc.path)
      if (sourceOwner) {
        groups.setActive(sourceOwner.group.id, sourceOwner.tab.id)
      } else {
        groups.openFileInFocused(doc.path, doc.id, { preview: false })
      }
    }
  }

  function setActiveTab(groupId: string, tabId: string) {
    groups.setActive(groupId, tabId)
    const tab = groups.getTab(tabId)
    if (isSourceDocumentTab(tab) && getDocument(tab.documentId)) {
      setActiveDocument(tab.documentId)
    }
  }

  function focusGroup(groupId: string) {
    groups.focusGroup(groupId)
    const tab = groups.getActiveTab(groupId)
    if (isSourceDocumentTab(tab) && getDocument(tab.documentId)) {
      setActiveDocument(tab.documentId)
    }
  }

  function pin(documentId: string) {
    groups.pinDocument(documentId)
  }

  function pinTab(tabId: string) {
    groups.pinTab(tabId)
  }

  function unpinTab(tabId: string) {
    // A dirty editor must never become replaceable while it owns unsaved
    // state. TabHost applies the same rule when dirty state first changes.
    if (tabHost.isDirty(tabId)) {
      groups.pinTab(tabId)
      return
    }
    groups.unpinTab(tabId)
  }

  function setSaving(id: string, saving: boolean) {
    writeSaving(saving ? beginTabSaving(savingDraft, id) : finishTabSaving(savingDraft, id))
  }

  function isSaving(id: string) {
    return isTabSaving(savingIds(), id)
  }

  function getActive() {
    return getActiveDocument()
  }

  function getByPath(path: string) {
    return getDocumentByPath(path)
  }

  function splitRight(): boolean {
    const ok = groups.splitRight()
    if (ok) {
      const tab = groups.getActiveTab()
      if (isSourceDocumentTab(tab) && getDocument(tab.documentId)) {
        setActiveDocument(tab.documentId)
      }
    }
    return ok
  }

  function splitTabBeside(
    tabId: string,
    relativeToGroupId: string,
    side: 'before' | 'after'
  ): boolean {
    const ok = groups.splitTabBeside(tabId, relativeToGroupId, side)
    if (ok) {
      const tab = groups.getTab(tabId)
      if (isSourceDocumentTab(tab) && getDocument(tab.documentId)) {
        setActiveDocument(tab.documentId)
      }
    }
    return ok
  }

  function canSplitTabBeside(tabId: string, relativeToGroupId: string): boolean {
    return groups.canSplitTabBeside(tabId, relativeToGroupId)
  }

  function createGroupBeside(relativeToGroupId: string, side: 'before' | 'after'): string | null {
    return groups.createGroupBeside(relativeToGroupId, side)
  }

  function canCreateGroupBeside(): boolean {
    return groups.canCreateGroupBeside()
  }

  function moveTab(
    tabId: string,
    toGroupId: string,
    index?: number,
    targetTabGroupId?: string | null
  ) {
    groups.moveTab(tabId, toGroupId, index, targetTabGroupId)
    const tab = groups.getTab(tabId)
    if (isSourceDocumentTab(tab) && getDocument(tab.documentId)) {
      setActiveDocument(tab.documentId)
    }
  }

  function remapPath(from: string, to: string) {
    remapDocuments(from, to)
    tabHost.remapPaths(from, to, () => groups.remapPath(from, to))
  }

  /**
   * Move an external tab (vanilla resource or standalone file) onto its imported project path,
   * keeping its editor session and any unsaved edits. Returns whether a tab showed `from`.
   */
  function adoptExternalPath(from: string, to: string): boolean {
    const shown = groups.listTabs().some(tab => sameDocumentPath(tab.path, from))
    // Live overlays (unsaved text and binary edits) follow the tab, as a rename moves them.
    controller.sources.remap(from, to)
    tabHost.remapPaths(
      from,
      to,
      () => {
        remapDocuments(from, to)
        for (const tab of groups.listTabs()) {
          if (sameDocumentPath(tab.path, from)) {
            tab.readonly = false
          }
        }
        groups.remapPath(from, to)
      },
      true
    )
    return shown
  }

  function rotateDocumentServices(): void {
    const retiring = documentServices
    documentServices = {}
    // Standalone hosts receive these ports directly. Mounted workspaces rebind
    // their service facade through the activation command event.
    if (tabHost.services === retiring) tabHost.configureServices(documentServices)
  }

  async function clear() {
    const previous = { controller, generation: controller.revision }
    controller.reset()
    rotateDocumentServices()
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
      writeSaving([])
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
    writeSaving([])
    controller = new WorkspaceController(controllerPorts)
    // Reserve the new authored owner before activation listeners bind services.
    if (nextProject && failures.length === 0) controller.bindAuthoredProject(nextProject)
    rotateDocumentServices()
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

  function isDirty(file: EditorDocument): boolean {
    return hasDirtyResource(file.path)
  }

  function hasUnsavedChanges(): boolean {
    return resources
      .list()
      .some(resource => hasTrackedResourceWork(resource) || hasUnsavedResourceChanges(resource))
  }
  const dirtyCountRead = createMemo(() => {
    const inventory = resources.read()
    // Resources can be acquired by visual editors after this computed has
    // already been evaluated. Depend on the store inventory as well as on
    // each resource's own dirty ref.
    const dirtyPaths = new Set<string>()
    for (const file of files()) {
      if (resources.forPath(file.path).some(resource => resource.dirty.value))
        dirtyPaths.add(normalizeDocumentPath(file.path))
    }
    for (const resource of inventory) {
      if (!resource.dirty.value) continue
      for (const path of resource.sourcePaths ?? []) dirtyPaths.add(normalizeDocumentPath(path))
    }
    return dirtyPaths.size
  })
  const dirtyCount = dirtyCountRead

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
    files,
    activeId,
    dirtyCount,
    isDirty,
    savingIds,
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
    updateMediaObjectUrl,
    close,
    closeTab,
    setActive,
    setActiveTab,
    focusGroup,
    pin,
    pinTab,
    unpinTab,
    setSaving,
    isSaving,
    getActive,
    getByPath,
    getResource,
    hasDirtyResource,
    hasUnsavedChanges,
    readResourceSource,
    getDocument,
    configureDocuments,
    splitRight,
    splitTabBeside,
    canSplitTabBeside,
    createGroupBeside,
    canCreateGroupBeside,
    moveTab,
    remapPath,
    adoptExternalPath,
    clear,
    tabGroups: groups.tabGroups,
    featureTabs: groups.tabGroups,
    snapshot: () => groups.snapshot(),
    groupStore: groups,
    tabHost
  }
}
