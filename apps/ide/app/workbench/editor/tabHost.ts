import { hasUnsavedResourceChanges, type TransactionResource } from '@salplabs/ide-core/workspace'
import { isReadonlyResourcePath, retainReadonlyResourcePath } from '../resources/resourceAccess'
import { createEffect, createSignal, runWithOwner, onCleanup } from '@solidjs/signals'
import { createLifetime } from '~/runtime/owner'
import { isSourceDocumentTab, type IdeTab } from './ideTabs'
import { recoveryFeatureSlot } from './tabGroups'
import type { EditorDefinitionRegistry, EditorSession } from './editorDefinitions'
import { editorPanelWorkspaceKey } from '../panels/editorPanelLayoutCache'
import { normalizeDocumentPath } from './documentIdentity'
import { TabStateStore } from './tabState'
import {
  portableEditorTab,
  type PortableEditorTab,
  type EditorRecoveryDraft,
  type EditorTabRecovery,
  type EditorTabRecoveryContext,
  type SerializedEditorTab
} from './editorTabRecovery'
import { EditorResourceRegistry, type EditorResourceHandle } from '../resources/editorResourceStore'
import type {
  AnyEditorResource,
  DocumentResource,
  DocumentStart
} from '../resources/editorResources'
import { DiscardedEdits } from '../resources/discardedEdits'
import { historyControllerFor } from '../resources/editorResources'
import { releaseAll } from '../resources/resourceOwnership'
import { flushResourceWork, hasTrackedResourceWork } from '../resources/resourcePendingWork'

export type TabInstance = EditorSession

function tabIdentity(tab: IdeTab): string {
  if (tab.lifecycle) return tab.lifecycle.identity(tab)
  if (isSourceDocumentTab(tab))
    return `${tab.kind}:${normalizeDocumentPath(tab.path)}:${tab.documentId}`
  switch (tab.kind) {
    case 'audio':
      return `${tab.kind}:${normalizeDocumentPath(tab.path)}:${tab.mime}`
    case 'diff':
      return `${tab.kind}:${normalizeDocumentPath(tab.path)}:${tab.staged ? 'staged' : 'worktree'}`
    case 'agent':
    case 'agent-review':
      return `${tab.kind}:${tab.threadId}`
  }
  throw new Error(`Editor tab ${tab.kind} has no lifecycle identity.`)
}

function ownedPaths(resource: AnyEditorResource): readonly string[] {
  return [...(resource.sourcePaths ?? []), ...(resource.heldPaths ?? [])]
}

export function isEditableTab(tab: IdeTab): boolean {
  if (tab.readonly || isReadonlyResourcePath(tab.path)) return false
  return isSourceDocumentTab(tab) || tab.lifecycle?.editable === true
}

/** Another file can still undo an edit they share. The registry disposes the resource after that. */
function sharesUndo(resource: AnyEditorResource): boolean {
  const member = resource as AnyEditorResource & Partial<TransactionResource>
  return (['undo', 'redo'] as const).some(direction =>
    member.transactionEntries?.(direction).some(({ members }) => members.size > 1)
  )
}

/**
 * Owns the runtime lifetime of editors independently from their presentation.
 * Moving a tab between groups can therefore remount a pane without losing its
 * state or leaking an editor controller.
 */
export class TabHost {
  private readonly lifetime = createLifetime()
  readonly state: TabStateStore
  readonly resources: EditorResourceRegistry
  private registry: EditorDefinitionRegistry | null
  private definitionVersion = 0
  private readonly definitionState = createSignal(0)
  readonly definitionRevision = this.definitionState[0]
  private registryGeneration = 0
  private pathRemapDepth = 0
  private adoptingReadonly = false
  private readonly tabGenerations = new Map<string, number>()
  private tabs: () => readonly IdeTab[] = () => []
  private pinConfiguredTab?: (tabId: string) => void
  private readonly documentEdits = new Map<string, () => void>()
  private readonly instances = new Map<string, TabInstance>()
  private readonly documentResources = new Map<string, EditorResourceHandle<DocumentResource>>()
  private readonly closing = new Map<string, Promise<void>>()
  private readonly sessionHandles = new Map<
    string,
    Array<EditorResourceHandle<AnyEditorResource>>
  >()
  private readonly recoveredTabReleases = new WeakMap<IdeTab, () => void>()

  constructor(options?: {
    registry?: EditorDefinitionRegistry
    state?: TabStateStore
    resources?: EditorResourceRegistry
  }) {
    this.registry = options?.registry ?? null
    this.state = options?.state ?? new TabStateStore()
    this.resources = options?.resources ?? new EditorResourceRegistry()
  }

  get definitionRegistry(): EditorDefinitionRegistry | null {
    return this.registry
  }

  configureTabs(tabs: () => readonly IdeTab[], pin?: (tabId: string) => void): void {
    this.tabs = tabs
    this.pinConfiguredTab = pin
  }

  /** Runs for every edit, so it leaves at the flag that nearly all tabs have already lost. */
  private pinResourceViews(resource: AnyEditorResource): void {
    for (const tab of this.tabs()) if (tab.preview) this.pinResourceView(tab, resource)
    for (const { tab } of this.instances.values())
      if (tab.preview) this.pinResourceView(tab, resource)
  }

  private pinResourceView(tab: IdeTab, resource: AnyEditorResource): void {
    if (!isEditableTab(tab)) return
    if (
      !this.instances.get(tab.id)?.resources.includes(resource) &&
      !this.dormantResources(tab).includes(resource)
    )
      return
    // Before the flag changes, so that the layout notices.
    this.pinConfiguredTab?.(tab.id)
    tab.preview = false
  }

  configureRegistry(registry: EditorDefinitionRegistry): void {
    this.registry = registry
    this.registryGeneration++
    this.definitionVersion++
    runWithOwner(null, () => this.definitionState[1](this.definitionVersion))
  }

  hasDefinition(kind: IdeTab['kind']): boolean {
    return this.registry?.list().some(definition => definition.type === kind) ?? false
  }

  /** Whether `acquire` works at once, without `prepare`. */
  isPrepared(tab: IdeTab): boolean {
    return this.hasDefinition(tab.kind) && !tab.readAgain
  }

  async prepare(tab: IdeTab): Promise<() => boolean> {
    const registry = this.registry
    const generation = this.registryGeneration
    const tabGeneration = this.tabGenerations.get(tab.id) ?? 0
    if (!registry) throw new Error('Editor registry is not configured.')
    await registry.ensure?.(tab.kind)
    await tab.readAgain?.(tab)
    if (generation !== this.registryGeneration)
      throw new Error('Editor workspace changed while loading.')
    if (tabGeneration !== (this.tabGenerations.get(tab.id) ?? 0))
      throw new Error('Editor tab closed while loading.')
    registry.get(tab.kind)
    // Recheck at session creation too: close can run between promise resolution
    // and the pane's continuation, after the checks above have completed.
    return () =>
      generation === this.registryGeneration &&
      tabGeneration === (this.tabGenerations.get(tab.id) ?? 0)
  }

  private releaseRecoveredTab(tab: IdeTab, recovery?: EditorTabRecovery): void {
    if (recovery?.releaseTab) recovery.releaseTab(tab)
    else tab.lifecycle?.release?.(tab, [])
  }

  private retainRecoveredTab(tab: IdeTab, recovery?: EditorTabRecovery): void {
    let released = false
    this.recoveredTabReleases.set(tab, () => {
      if (released) return
      released = true
      this.releaseRecoveredTab(tab, recovery)
    })
  }

  /** Release a reconstructed tab that never transferred to group ownership. */
  releaseRecoveryTab(tab: IdeTab): void {
    const retained = this.recoveredTabReleases.get(tab)
    if (retained) return retained()
    const recovery = this.registry?.list().find(entry => entry.type === tab.kind)?.recovery
    this.releaseRecoveredTab(tab, recovery)
  }

  /** Describe a cold editor without acquiring its session or serializing working copies. */
  async serializeTabMetadata(tab: IdeTab): Promise<PortableEditorTab> {
    const registry = this.registry
    const generation = this.registryGeneration
    if (!registry) throw new Error('Editor definitions are unavailable.')
    if (!this.hasDefinition(tab.kind)) await registry.ensure?.(tab.kind)
    if (registry !== this.registry || generation !== this.registryGeneration)
      throw new Error('Editor metadata request is stale.')
    const definition = registry.list().find(entry => entry.type === tab.kind)
    if (!definition?.recovery)
      throw new Error(`The ${tab.kind} view cannot be saved in a tab group.`)
    const descriptor = portableEditorTab({
      ...definition.recovery.serializeTab?.(tab),
      kind: tab.kind,
      path: tab.path,
      ...(tab.readonly ? { readonly: true } : {}),
      ...(isSourceDocumentTab(tab) ? { sourceDocument: true } : {})
    })
    if (!descriptor) throw new Error('This editor returned nonportable tab metadata.')
    return descriptor
  }

  /** Revive feature-owned tab behavior before identity or session acquisition. */
  async restoreTab(
    serialized: SerializedEditorTab,
    context: EditorTabRecoveryContext
  ): Promise<IdeTab | null> {
    if (!context.isCurrent() || !serialized || typeof serialized.kind !== 'string') return null
    const registry = this.registry
    const generation = this.registryGeneration
    const current = () =>
      context.isCurrent() && registry === this.registry && generation === this.registryGeneration
    if (!registry) return null
    if (!this.hasDefinition(serialized.kind as IdeTab['kind']))
      await registry.ensure?.(serialized.kind as IdeTab['kind'])
    if (!current()) return null
    const definition = registry.list().find(entry => entry.type === serialized.kind)
    const tab = await definition?.recovery?.restoreTab(serialized, context)
    if (!tab) return null
    if (serialized.readonly === true) tab.readonly = true
    const featureSlot = recoveryFeatureSlot(serialized.featureSlot)
    if (featureSlot) tab.featureSlot = featureSlot
    this.retainRecoveredTab(tab, definition?.recovery)
    if (!current()) {
      this.releaseRecoveryTab(tab)
      return null
    }
    return tab
  }

  /** Ask registered features to create a resource owner for an otherwise orphaned draft. */
  async openDraft(
    draft: EditorRecoveryDraft,
    context: EditorTabRecoveryContext
  ): Promise<IdeTab | null> {
    const registry = this.registry
    const generation = this.registryGeneration
    const current = () =>
      context.isCurrent() && registry === this.registry && generation === this.registryGeneration
    if (!registry || !current()) return null
    if (registry.ensureRecovery) await registry.ensureRecovery(draft)
    for (const definition of registry.list()) {
      if (!current()) return null
      const tab = await definition.recovery?.openDraft?.(draft, context)
      if (!tab) continue
      this.retainRecoveredTab(tab, definition.recovery)
      if (!current()) {
        this.releaseRecoveryTab(tab)
        return null
      }
      return tab
    }
    return null
  }

  /** Keep a background source alive until its owning document closes. */
  retainDocumentResource(
    documentId: string,
    path: string,
    start?: DocumentStart
  ): DocumentResource {
    const existing = this.documentResources.get(documentId)
    if (existing) return existing.resource
    const handle = this.resources.acquireDocument(path, start)
    this.documentResources.set(documentId, handle)
    const { resource } = handle
    const stop = resource.subscribeEdits?.(() => this.pinResourceViews(resource))
    if (stop) this.documentEdits.set(documentId, stop)
    return resource
  }

  releaseDocumentResource(documentId: string): void {
    this.documentEdits.get(documentId)?.()
    this.documentEdits.delete(documentId)
    this.documentResources.get(documentId)?.release()
    this.documentResources.delete(documentId)
  }

  sourcePaths(tab: IdeTab): readonly string[] {
    if (tab.lifecycle?.retainsSource === false) return []
    const paths =
      this.instances.get(tab.id)?.resources.flatMap(resource => resource.sourcePaths ?? []) ?? []
    return [
      ...new Set([tab.path, ...(paths.length ? paths : (tab.lifecycle?.sourcePaths?.(tab) ?? []))])
    ]
  }

  /** Every file whose drafts this tab owns, linked files it does not represent included. */
  ownedPaths(tab: IdeTab): readonly string[] {
    const held =
      this.instances.get(tab.id)?.resources.flatMap(resource => resource.heldPaths ?? []) ?? []
    return [...new Set([...this.sourcePaths(tab), ...held])]
  }

  /** Navigation can represent related files without changing canonical save ownership. */
  representedPaths(tab: IdeTab): readonly string[] {
    const related =
      this.instances
        .get(tab.id)
        ?.resources.flatMap(resource => resource.navigationPaths?.() ?? []) ?? []
    return [
      ...new Set(
        [
          ...this.sourcePaths(tab),
          ...(tab.lifecycle?.sourcePaths?.(tab) ?? []),
          ...related,
          tab.featureSlot?.memberPath,
          tab.lifecycle?.viewPath?.(tab)
        ].filter((path): path is string => !!path)
      )
    ]
  }

  /** A rename keeps mounted resources/history alive while their ownership metadata moves. */
  remapPaths(from: string, to: string, remapTabs: () => void, adoptReadonly = false): void {
    this.resources.assertCanMove(from, to)
    this.pathRemapDepth++
    this.adoptingReadonly = adoptReadonly
    try {
      for (const resource of this.resources.list()) resource.remapPath?.(from, to)
      remapTabs()
      this.state.movePlaces(from, to)
      for (const session of this.instances.values()) {
        if (adoptReadonly || session.tab.lifecycle?.retainOnRename)
          session.identity = tabIdentity(session.tab)
      }
    } finally {
      this.pathRemapDepth--
      this.adoptingReadonly = false
      this.resources.pathsChanged()
    }
  }

  private retainsDuringRename(tab: IdeTab): boolean {
    // Synchronous pane watchers see each reactive path write before remapTabs
    // returns. Keep opted-in sessions until their final identity is installed.
    return (
      this.pathRemapDepth > 0 && (this.adoptingReadonly || tab.lifecycle?.retainOnRename === true)
    )
  }

  /** A renamed file keeps its state for the next session. Anything else starts afresh. */
  private dropState(old: TabInstance, tab: IdeTab): void {
    const document = isSourceDocumentTab(tab) && this.resources.documentAt(tab.path)
    if (document && old.definition.type === tab.kind && old.resources.includes(document))
      this.state.handOver(tab.id)
    else this.state.remove(tab.id)
  }

  identity(tab: IdeTab): string {
    return tabIdentity(tab)
  }

  acquire(tab: IdeTab): TabInstance {
    if (tab.readAgain) throw new Error(`${tab.path} has not been read yet.`)
    const existing = this.instances.get(tab.id)
    const identity = tabIdentity(tab)
    // Reactive callers may supply a new proxy for the same logical tab. Object
    // identity is therefore not a safe lifetime boundary. Conversely, the
    // same id can be reused for a different document or editor kind, which
    // must dispose the old controller and reset its view state.
    if (existing && (existing.identity === identity || this.retainsDuringRename(tab))) {
      existing.tab = tab
      if (this.isDirty(tab.id)) tab.preview = false
      return existing
    }
    const definitionRegistry = this.registry
    if (!definitionRegistry) {
      throw new Error(
        'TabHost must be configured with an editor definition registry before acquiring a tab.'
      )
    }
    const definition = definitionRegistry.get(tab.kind)
    // Acquire replacement source ownership before releasing the old session.
    // Features may share canonical documents across different composite inputs.
    const owner = this.lifetime.run(() => createLifetime())
    if (!owner) throw new Error('Editor tab host has been disposed.')
    let setup: ReturnType<typeof definition.createSession>
    try {
      if (tab.readonly) owner.run(() => onCleanup(retainReadonlyResourcePath(tab.path)))
      setup = owner.run(() => definition.createSession({ tab, resources: this.resources }))!
    } catch (error) {
      owner.dispose()
      throw error
    }
    let viewState: EditorSession['viewState']
    try {
      if (existing) this.dropState(existing, tab)
      existing?.dispose()
      viewState = this.state.getOrCreate.bind(this.state)(tab.id, {
        version: 1,
        create: () => definition.createViewState(tab),
        place: isSourceDocumentTab(tab)
          ? `${tab.kind}:${normalizeDocumentPath(tab.path)}`
          : undefined
      })
    } catch (error) {
      try {
        releaseAll([...setup.resources, { release: () => owner.dispose() }])
      } catch (cleanup) {
        throw new AggregateError([error, cleanup], 'Failed to replace editor session', {
          cause: cleanup
        })
      }
      throw error
    }
    let disposed = false
    const snapshotViewState = this.state.snapshotReader<EditorSession['viewState']>(tab.id)
    const resourceHandles = setup.resources
    const resources = resourceHandles.map(handle => handle.resource)
    const history =
      isSourceDocumentTab(tab) || tab.lifecycle?.editable === true
        ? historyControllerFor(
            resources.find(
              resource => 'history' in resource || 'undo' in resource || 'redo' in resource
            ) as
              | {
                  history?: never
                  undo?: () => void | Promise<void>
                  redo?: () => void | Promise<void>
                }
              | undefined
          )
        : undefined
    let stopDirtyWatch: (() => void) | undefined
    const instance: TabInstance = {
      tab,
      identity,
      workspaceKey: editorPanelWorkspaceKey(this.resources.services.authoredProject),
      definition,
      viewState,
      updateViewState: edit => {
        if (!disposed) this.state.mutate(tab.id, edit)
      },
      connectViewState: read => (disposed ? () => {} : this.state.connect(tab.id, read)),
      snapshotViewState: () => snapshotViewState() ?? viewState,
      resources,
      context: setup.context,
      history,
      dispose: () => {
        if (disposed) return
        disposed = true
        try {
          releaseAll([
            { release: () => stopDirtyWatch?.() },
            ...resourceHandles,
            { release: () => owner.dispose() }
          ])
        } finally {
          if (this.instances.get(tab.id) === instance) this.instances.delete(tab.id)
          this.sessionHandles.delete(tab.id)
        }
      }
    }
    this.instances.set(tab.id, instance)
    this.sessionHandles.set(tab.id, resourceHandles)
    if (isEditableTab(tab)) {
      // Pin at command admission, before parsing or native publication can yield.
      const documents = resources.filter(
        resource => resource.kind === 'document'
      ) as DocumentResource[]
      const subscriptions = documents.flatMap(resource =>
        resource.subscribeEdits
          ? [
              resource.subscribeEdits(() => {
                if (!disposed) this.pinResourceViews(resource)
              })
            ]
          : []
      )
      if (documents.some(resource => hasUnsavedResourceChanges(resource)))
        instance.tab.preview = false
      // Non-text controllers retain their existing projection until their native slice.
      const legacy = resources.filter(resource => resource.kind !== 'document')
      const legacyLifetime = legacy.length ? owner.run(() => createLifetime()) : null
      legacyLifetime?.run(() =>
        createEffect(
          () => legacy.some(resource => resource.dirty.value),
          dirty => {
            if (dirty) instance.tab.preview = false
          }
        )
      )
      stopDirtyWatch = () => {
        for (const unsubscribe of subscriptions) unsubscribe()
        legacyLifetime?.dispose()
      }
    }
    return instance
  }

  /** Whether an editable tab currently owns at least one dirty resource. */
  isDirty(tabId: string): boolean {
    const instance = this.instances.get(tabId)
    const tab = instance?.tab ?? this.tabs().find(tab => tab.id === tabId)
    if (!tab || !isEditableTab(tab)) return false
    return (instance?.resources ?? this.dormantResources(tab)).some(
      resource => hasTrackedResourceWork(resource) || hasUnsavedResourceChanges(resource)
    )
  }

  /** The tab's text files with unsaved edits, those its studio changes beside its own included. */
  unsavedDocuments(tabId: string): DocumentResource[] {
    const tab = this.tabs().find(tab => tab.id === tabId)
    const resources =
      this.instances.get(tabId)?.resources ??
      (tab && isEditableTab(tab) ? this.dormantResources(tab) : [])
    const documents = resources
      .flatMap(resource => [...(resource.sourcePaths ?? []), ...(resource.heldPaths ?? [])])
      .flatMap(path => this.resources.forPath(path))
      .filter(
        (resource): resource is DocumentResource =>
          resource.kind === 'document' && hasUnsavedResourceChanges(resource)
      )
    return [...new Set(documents)]
  }

  /** Native dirty publication for UI; command admission must keep using isDirty(). */
  readDirty(tabId: string): boolean {
    const { unsaved, unsavedPaths, read } = this.resources
    if (!unsaved().size) return false
    // A tab may get its session later, with files that were unsaved before.
    read()
    const instance = this.instances.get(tabId)
    const tab = instance?.tab ?? this.tabs().find(tab => tab.id === tabId)
    if (!tab || !isEditableTab(tab)) return false
    return instance
      ? instance.resources.some(resource => unsaved().has(resource))
      : this.sourcePaths(tab).some(path => unsavedPaths[normalizeDocumentPath(path)])
  }

  /** Cold tab paths still identify already-live canonical resources. */
  private dormantResources(tab: IdeTab): AnyEditorResource[] {
    return [...new Set(this.sourcePaths(tab).flatMap(path => this.resources.forPath(path)))]
  }

  /**
   * True when this tab is the last view of at least one dirty resource.
   * Shared views must close without prompting or discarding sibling edits.
   */
  hasExclusiveDirtyResources(tabId: string): boolean {
    return this.closingResources([tabId]).length > 0
  }

  /** The files that other tabs still show when `closing` are gone. */
  private outsideResources(closing: ReadonlySet<string>): Set<AnyEditorResource> {
    const outside = this.tabs().filter(tab => !closing.has(tab.id) && isEditableTab(tab))
    const canonicalLeaves = (paths: readonly string[]) =>
      [...new Set(paths.flatMap(path => this.resources.forPath(path)))].filter(
        resource => resource.kind === 'document' || resource.kind === 'binary'
      )
    const outsideResources = new Set<AnyEditorResource>()
    for (const tab of outside) {
      const instance = this.instances.get(tab.id)
      if (instance)
        for (const resource of instance.resources) {
          outsideResources.add(resource)
          // Composite sessions retain their child handles internally. Their
          // surviving view protects every child, even if no source pane mounted.
          for (const child of canonicalLeaves(ownedPaths(resource))) outsideResources.add(child)
        }
      // A cold source view only owns its declared authored paths. Expanding
      // every composite indexed at that path would protect unrelated siblings.
      const declaredPaths = new Set(this.sourcePaths(tab).map(normalizeDocumentPath))
      for (const resource of canonicalLeaves([...declaredPaths])) outsideResources.add(resource)
      if (!instance)
        for (const resource of this.dormantResources(tab)) {
          const fullyRepresented =
            resource.sourcePaths?.length &&
            resource.sourcePaths.every(path => declaredPaths.has(normalizeDocumentPath(path)))
          const sameView = [...closing].some(id => {
            const owner = this.instances.get(id)?.tab ?? this.tabs().find(tab => tab.id === id)
            return owner && tabIdentity(owner) === tabIdentity(tab)
          })
          if (fullyRepresented || sameView) {
            outsideResources.add(resource)
            for (const child of canonicalLeaves(ownedPaths(resource))) outsideResources.add(child)
          }
        }
    }
    return outsideResources
  }

  /** Treat all retiring views as one owner when determining whether drafts survive. */
  private closingResources(tabIds: readonly string[]): AnyEditorResource[] {
    const closing = new Set(tabIds)
    const resources = new Set<AnyEditorResource>()
    for (const id of closing) {
      const instance = this.instances.get(id)
      const tab = instance?.tab ?? this.tabs().find(tab => tab.id === id)
      if (tab && isEditableTab(tab))
        for (const resource of instance?.resources ?? this.dormantResources(tab))
          resources.add(resource)
    }
    const outsideResources = this.outsideResources(closing)
    const candidates = new Set<AnyEditorResource>()
    for (const resource of resources) {
      const leaves =
        resource.kind === 'collection'
          ? [...new Set(ownedPaths(resource).flatMap(path => this.resources.forPath(path)))].filter(
              child => child !== resource && (child.kind === 'document' || child.kind === 'binary')
            )
          : []
      // A composite's revert can affect every child. If any child remains with
      // an outside view, persist only its exclusive canonical siblings.
      if (
        outsideResources.has(resource) ||
        leaves.some(child => hasUnsavedResourceChanges(child) && outsideResources.has(child))
      ) {
        for (const child of leaves) if (!outsideResources.has(child)) candidates.add(child)
      } else candidates.add(resource)
    }
    return [...candidates].filter(resource => {
      if (!hasUnsavedResourceChanges(resource) || outsideResources.has(resource)) return false
      const handle = [...closing]
        .flatMap(id => this.sessionHandles.get(id) ?? [])
        .find(handle => handle.resource === resource)
      if (!handle) return true
      let references = [...closing]
        .flatMap(id => this.sessionHandles.get(id) ?? [])
        .filter(handle => handle.resource === resource).length
      for (const background of this.documentResources.values())
        if (background.resource === resource) references++
      return handle.references() <= references
    })
  }

  /** Canonical paths, counted once even when several closing views share them. */
  dirtyCloseFiles(tabIds: readonly string[]): string[] {
    const paths = new Set<string>()
    for (const resource of this.closingResources(tabIds)) {
      const owned =
        resource.kind === 'collection' ? ownedPaths(resource) : (resource.sourcePaths ?? [])
      const represented = owned.length
        ? owned
        : tabIds.flatMap(id => {
            const tab = this.instances.get(id)?.tab ?? this.tabs().find(tab => tab.id === id)
            return tab &&
              (this.instances.get(id)?.resources ?? this.dormantResources(tab)).includes(resource)
              ? [tab.path]
              : []
          })
      // Composite resources aggregate child dirtiness; count the dirty authored
      // documents rather than every clean source indexed by the composite.
      const leaves =
        resource.kind === 'collection'
          ? represented
              .flatMap(path => this.resources.forPath(path))
              .filter(
                child =>
                  child !== resource &&
                  (child.kind === 'document' || child.kind === 'binary') &&
                  hasUnsavedResourceChanges(child)
              )
          : []
      for (const path of leaves.length
        ? leaves.flatMap(child => child.sourcePaths ?? [])
        : represented)
        paths.add(normalizeDocumentPath(path))
    }
    return [...paths]
  }

  async saveTabs(tabIds: readonly string[]): Promise<boolean> {
    const resources = this.closingResources(tabIds).sort(
      (left, right) => Number(right.kind === 'collection') - Number(left.kind === 'collection')
    )
    await this.resources.save(resources)
    return this.closingResources(tabIds).length === 0
  }

  async discardTabs(tabIds: readonly string[]): Promise<boolean> {
    let discarded = true
    const kept = this.outsideResources(new Set(tabIds))
    const resources = this.closingResources(tabIds).sort(
      (left, right) => Number(right.kind === 'collection') - Number(left.kind === 'collection')
    )
    const approved = new DiscardedEdits(resources)
    for (const resource of resources) {
      if (!hasUnsavedResourceChanges(resource)) continue
      // Someone can edit a file while the ones before it are read again.
      if (!approved.includes(resource) || !(await this.resources.discard([resource], kept)))
        discarded = false
    }
    return discarded
  }

  get(tabId: string, tab?: IdeTab): TabInstance | undefined {
    const instance = this.instances.get(tabId)
    if (
      !instance ||
      !tab ||
      instance.identity === tabIdentity(tab) ||
      this.retainsDuringRename(tab)
    )
      return instance

    // A tab id is a UI slot, not a document identity. Workspace operations can
    // observe the replacement before the pane host gets a chance to call
    // acquire(), so invalidate the old session here as well. Route through
    // close() so a last-ref dirty resource still flushes before dispose.
    this.dropState(instance, tab)
    void this.close(tabId)
    return undefined
  }

  release(tabId: string) {
    void this.close(tabId)
  }

  /**
   * Await resource flush/close for a tab session, then release handles.
   * Shared resources are only closed when this tab holds the last reference.
   * Concurrent closes for the same tab share one promise.
   */
  close(tabId: string): Promise<void> {
    const pending = this.closing.get(tabId)
    if (pending) return pending
    this.tabGenerations.set(tabId, (this.tabGenerations.get(tabId) ?? 0) + 1)
    const instance = this.instances.get(tabId)
    if (!instance) return Promise.resolve()
    const handles = this.sessionHandles.get(tabId) ?? []
    const work = (async () => {
      const failures: unknown[] = []
      try {
        for (const handle of handles) {
          // Other tabs/background retainers still need the live resource.
          if (handle.references() > 1) continue
          try {
            await flushResourceWork(handle.resource)
          } catch (error) {
            failures.push(error)
          }
          if (sharesUndo(handle.resource)) continue
          try {
            await handle.resource.close?.()
          } catch (error) {
            failures.push(error)
          }
        }
        try {
          instance.dispose()
        } catch (error) {
          failures.push(error)
        }
      } finally {
        // An empty/shared-only session can finish synchronously. Yield until
        // the close promise is registered before removing its map entry.
        await Promise.resolve()
        this.closing.delete(tabId)
      }
      if (failures.length === 1) throw failures[0]
      if (failures.length) throw new AggregateError(failures, 'Could not close tab resources')
    })()
    this.closing.set(tabId, work)
    return work
  }

  async save(tabId: string): Promise<boolean> {
    const instance = this.instances.get(tabId)
    const tab = this.tabs().find(tab => tab.id === tabId)
    const resources =
      instance?.resources ?? (tab && isEditableTab(tab) ? this.dormantResources(tab) : [])
    if (!resources.length) return false
    return await this.resources.save(resources)
  }

  /** Explicit user revert reloads shared sources for all their consumers. */
  async revert(tabId: string): Promise<boolean> {
    const instance = this.instances.get(tabId)
    const tab = this.tabs().find(tab => tab.id === tabId)
    const resources =
      instance?.resources ?? (tab && isEditableTab(tab) ? this.dormantResources(tab) : [])
    if (!resources.length) return false
    return await this.resources.revert(resources)
  }

  async discard(tabId: string): Promise<boolean> {
    return this.discardTabs([tabId])
  }

  async clear(): Promise<void> {
    this.registryGeneration++
    const failures: unknown[] = []
    const pending = new Map(this.closing)
    for (const id of this.instances.keys()) {
      if (!pending.has(id)) pending.set(id, this.close(id))
    }
    for (const result of await Promise.allSettled(pending.values())) {
      if (result.status === 'rejected') failures.push(result.reason)
    }
    // Background documents can retain resources after every pane has closed.
    // Await their writes and release before dropping the registry's ownership.
    for (const resource of this.resources.list()) {
      try {
        await flushResourceWork(resource)
      } catch (error) {
        failures.push(error)
      }
      try {
        await resource.close?.()
      } catch (error) {
        failures.push(error)
      }
    }
    this.instances.clear()
    this.closing.clear()
    this.tabGenerations.clear()
    this.sessionHandles.clear()
    for (const stop of this.documentEdits.values()) {
      try {
        stop()
      } catch (error) {
        failures.push(error)
      }
    }
    this.documentEdits.clear()
    for (const handle of this.documentResources.values()) {
      try {
        handle.release()
      } catch (error) {
        failures.push(error)
      }
    }
    this.documentResources.clear()
    try {
      this.resources.clear()
    } catch (error) {
      failures.push(error)
    }
    if (failures.length === 1) throw failures[0]
    if (failures.length) throw new AggregateError(failures, 'Could not clear tab host')
  }
}
