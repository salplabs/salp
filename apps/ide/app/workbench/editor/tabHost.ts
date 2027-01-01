import { hasUnsavedResourceChangesNow } from '@salplabs/ide-core/workspace'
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
import type { AnyEditorResource, DocumentResource } from '../resources/editorResources'
import { DiscardedEdits } from '../resources/discardedEdits'
import { historyControllerFor } from '../resources/editorResources'
import { releaseAll } from '../resources/resourceOwnership'
import { flushResourceWork, hasTrackedResourceWork } from '../resources/resourcePendingWork'

export type TabInstance = EditorSession

function tabIdentity(tab: IdeTab): string {
  if (tab.lifecycle) return tab.lifecycle.identity(tab)
  if (isSourceDocumentTab(tab)) return `${tab.kind}:${normalizeDocumentPath(tab.path)}`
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

export function isEditableTab(tab: IdeTab): boolean {
  if (tab.readonly || isReadonlyResourcePath(tab.path)) return false
  return isSourceDocumentTab(tab) || tab.lifecycle?.editable === true
}

/** Collections consist of other resources. Everything else stands for its own files. */
const isCollection = (resource: AnyEditorResource) => resource.kind === 'collection'

const collectionsFirst = (left: AnyEditorResource, right: AnyEditorResource) =>
  Number(isCollection(right)) - Number(isCollection(left))

type TabSession = {
  instance: TabInstance
  handles: readonly EditorResourceHandle<AnyEditorResource>[]
}

/** What the host has for an open tab. The group store owns the tab itself. */
type TabSlot = {
  /** Missing while the editor loads. */
  session: TabSession | null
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
  private tabs: () => readonly IdeTab[] = () => []
  private pinConfiguredTab?: (tabId: string) => void
  private readonly slots = new Map<string, TabSlot>()
  /** Closed tabs whose files still finish their work. */
  private readonly closing = new Map<string, Promise<void>>()
  private readonly recoveredTabReleases = new WeakMap<IdeTab, () => void>()

  constructor(options?: {
    registry?: EditorDefinitionRegistry
    state?: TabStateStore
    resources?: EditorResourceRegistry
  }) {
    this.registry = options?.registry ?? null
    this.state = options?.state ?? new TabStateStore()
    this.resources = options?.resources ?? new EditorResourceRegistry()
    this.resources.onEdit = document => this.pinViewsOf(document)
    this.resources.openPaths = () =>
      this.tabs()
        .filter(tab => !this.sessionOf(tab.id))
        .flatMap(tab => this.sourcePaths(tab))
    this.lifetime.run(() =>
      createEffect(this.resources.unsaved, unsaved => {
        for (const resource of unsaved) this.pinViewsOf(resource)
      })
    )
  }

  private slot(tabId: string): TabSlot {
    let slot = this.slots.get(tabId)
    if (!slot) this.slots.set(tabId, (slot = { session: null }))
    return slot
  }

  private sessionOf(tabId: string): TabInstance | undefined {
    return this.slots.get(tabId)?.session?.instance
  }

  private sessions(): TabInstance[] {
    return [...this.slots.values()].flatMap(({ session }) => session?.instance ?? [])
  }

  private tab(tabId: string): IdeTab | undefined {
    return this.sessionOf(tabId)?.tab ?? this.tabs().find(tab => tab.id === tabId)
  }

  get definitionRegistry(): EditorDefinitionRegistry | null {
    return this.registry
  }

  configureTabs(tabs: () => readonly IdeTab[], pin?: (tabId: string) => void): void {
    this.tabs = tabs
    this.pinConfiguredTab = pin
  }

  /** Runs for every edit, so it leaves at the flag that nearly all tabs have already lost. */
  private pinViewsOf(resource: AnyEditorResource): void {
    for (const tab of this.tabs()) if (tab.preview) this.pinViewOf(tab, resource)
    for (const { tab } of this.sessions()) if (tab.preview) this.pinViewOf(tab, resource)
  }

  private pinViewOf(tab: IdeTab, resource: AnyEditorResource): void {
    if (!isEditableTab(tab) || !this.resourcesOf(tab).includes(resource)) return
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
    return this.registry?.list().some(definition => definition.kind === kind) ?? false
  }

  /** Whether `acquire` works at once, without `prepare`. */
  isPrepared(tab: IdeTab): boolean {
    return this.hasDefinition(tab.kind) && !tab.readAgain
  }

  async prepare(tab: IdeTab): Promise<() => boolean> {
    const registry = this.registry
    const generation = this.registryGeneration
    const slot = this.slot(tab.id)
    if (!registry) throw new Error('Editor registry is not configured.')
    await registry.ensure?.(tab.kind)
    await tab.readAgain?.(tab)
    if (generation !== this.registryGeneration)
      throw new Error('Editor workspace changed while loading.')
    if (this.slots.get(tab.id) !== slot) throw new Error('Editor tab closed while loading.')
    registry.get(tab.kind)
    // Recheck at session creation too: close can run between promise resolution
    // and the pane's continuation, after the checks above have completed.
    return () => generation === this.registryGeneration && this.slots.get(tab.id) === slot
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
    const recovery = this.registry?.list().find(entry => entry.kind === tab.kind)?.recovery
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
    const definition = registry.list().find(entry => entry.kind === tab.kind)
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
    const definition = registry.list().find(entry => entry.kind === serialized.kind)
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

  sourcePaths(tab: IdeTab): readonly string[] {
    if (tab.lifecycle?.retainsSource === false) return []
    const paths =
      this.sessionOf(tab.id)?.resources.flatMap(resource => resource.sourcePaths ?? []) ?? []
    return [
      ...new Set([tab.path, ...(paths.length ? paths : (tab.lifecycle?.sourcePaths?.(tab) ?? []))])
    ]
  }

  /** Every file whose drafts this tab owns, linked files it does not represent included. */
  ownedPaths(tab: IdeTab): readonly string[] {
    const held =
      this.sessionOf(tab.id)?.resources.flatMap(resource => resource.heldPaths ?? []) ?? []
    return [...new Set([...this.sourcePaths(tab), ...held])]
  }

  /** Navigation can represent related files without changing canonical save ownership. */
  representedPaths(tab: IdeTab): readonly string[] {
    const related =
      this.sessionOf(tab.id)?.resources.flatMap(resource => resource.navigationPaths?.() ?? []) ??
      []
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
      for (const session of this.sessions()) {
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
    if (document && old.definition.kind === tab.kind && old.resources.includes(document))
      this.state.handOver(tab.id)
    else this.state.remove(tab.id)
  }

  identity(tab: IdeTab): string {
    return tabIdentity(tab)
  }

  acquire(tab: IdeTab): TabInstance {
    if (tab.readAgain) throw new Error(`${tab.path} has not been read yet.`)
    const slot = this.slot(tab.id)
    const existing = slot.session?.instance
    const identity = tabIdentity(tab)
    // Reactive callers may supply a new proxy for the same logical tab. Object
    // identity is therefore not a safe lifetime boundary. Conversely, the
    // same id can be reused for a different document or editor kind, which
    // must dispose the old controller and reset its view state.
    if (existing && (existing.identity === identity || this.retainsDuringRename(tab))) {
      existing.tab = tab
      if (this.isDirtyNow(tab.id)) tab.preview = false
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
        // First, because a tab without a session keeps what it shows open.
        if (slot.session?.instance === instance) slot.session = null
        releaseAll([...resourceHandles, { release: () => owner.dispose() }])
      }
    }
    slot.session = { instance, handles: resourceHandles }
    if (this.isDirtyNow(tab.id)) tab.preview = false
    return instance
  }

  /** The resources of a tab's session, or what other tabs have open of its files. */
  private resourcesOf(tab: IdeTab): readonly AnyEditorResource[] {
    return (
      this.sessionOf(tab.id)?.resources ?? [
        ...new Set(this.sourcePaths(tab).flatMap(path => this.resources.forPath(path)))
      ]
    )
  }

  private editableResources(tabId: string): readonly AnyEditorResource[] {
    const tab = this.tab(tabId)
    return tab && isEditableTab(tab) ? this.resourcesOf(tab) : []
  }

  /** Whether a file of the tab has unsaved changes, for commands. */
  isDirtyNow(tabId: string): boolean {
    return this.editableResources(tabId).some(
      resource => hasTrackedResourceWork(resource) || hasUnsavedResourceChangesNow(resource)
    )
  }

  /** The tab's text files with unsaved edits, those its studio changes beside its own included. */
  unsavedDocuments(tabId: string): DocumentResource[] {
    const documents = this.editableResources(tabId)
      .flatMap(resource => this.withFiles(resource))
      .filter(
        (resource): resource is DocumentResource =>
          resource.kind === 'document' && hasUnsavedResourceChangesNow(resource)
      )
    return [...new Set(documents)]
  }

  /** `isDirtyNow` for components, which follow it. */
  isDirty(tabId: string): boolean {
    const { unsaved, unsavedPaths, read } = this.resources
    if (!unsaved().size) return false
    // A tab may get its session later, with files that were unsaved before.
    read()
    const instance = this.sessionOf(tabId)
    const tab = this.tab(tabId)
    if (!tab || !isEditableTab(tab)) return false
    return instance
      ? instance.resources.some(resource => unsaved().has(resource))
      : this.sourcePaths(tab).some(path => unsavedPaths[normalizeDocumentPath(path)])
  }

  /** The files at a path, without collections that have it among others. */
  private filesAt(paths: readonly string[]): AnyEditorResource[] {
    return paths.flatMap(path => this.resources.forPath(path)).filter(file => !isCollection(file))
  }

  /** A resource and the files that it keeps open, which are not always all of its `sourcePaths`. */
  private withFiles(resource: AnyEditorResource): AnyEditorResource[] {
    return [resource, ...(resource.members?.() ?? []), ...this.filesAt(resource.heldPaths ?? [])]
  }

  /** What these tabs can save. A tab without a session gets all of its files with the session. */
  private heldBy(tabs: readonly IdeTab[]): Set<AnyEditorResource> {
    return new Set(
      tabs
        .filter(isEditableTab)
        .flatMap(
          tab =>
            this.sessionOf(tab.id)?.resources.flatMap(resource => this.withFiles(resource)) ??
            this.filesAt(this.sourcePaths(tab))
        )
    )
  }

  /** What the other tabs still have when `closing` are gone. */
  private keptWithout(closing: ReadonlySet<string>): Set<AnyEditorResource> {
    return this.heldBy(this.tabs().filter(tab => !closing.has(tab.id)))
  }

  /**
   * Unsaved resources that only these tabs can save. A preview may still show one of them.
   * Collections come before their files.
   */
  private lostWith(tabIds: readonly string[]): AnyEditorResource[] {
    const closing = new Set(tabIds)
    const kept = this.keptWithout(closing)
    return [...this.heldBy([...closing].flatMap(id => this.tab(id) ?? []))]
      .filter(
        resource =>
          !kept.has(resource) &&
          hasUnsavedResourceChangesNow(resource) &&
          // Saving or discarding a collection includes all of its files. If another tab keeps one,
          // only the others count, each on its own.
          !(isCollection(resource) && this.unsavedFiles(resource).some(file => kept.has(file)))
      )
      .sort(collectionsFirst)
  }

  private unsavedFiles(collection: AnyEditorResource): readonly AnyEditorResource[] {
    return collection.members?.().filter(hasUnsavedResourceChangesNow) ?? []
  }

  /** The files with changes that closing a tab loses. */
  lostFiles(tabId: string): AnyEditorResource[] {
    return this.lostWith([tabId]).filter(file => !isCollection(file))
  }

  /** The files with changes that closing these tabs loses. */
  dirtyCloseFiles(tabIds: readonly string[]): string[] {
    const paths = this.lostWith(tabIds).flatMap(resource => {
      const files = isCollection(resource) ? this.unsavedFiles(resource) : []
      const owned = files.length
        ? files.flatMap(file => file.sourcePaths ?? [])
        : (resource.sourcePaths ?? [])
      if (owned.length) return owned
      return tabIds.flatMap(id => {
        const tab = this.tab(id)
        return tab && this.resourcesOf(tab).includes(resource) ? [tab.path] : []
      })
    })
    return [...new Set(paths.map(normalizeDocumentPath))]
  }

  async saveTabs(tabIds: readonly string[]): Promise<boolean> {
    await this.resources.save(this.lostWith(tabIds))
    return this.lostWith(tabIds).length === 0
  }

  async discardTabs(tabIds: readonly string[]): Promise<boolean> {
    let discarded = true
    const lost = this.lostWith(tabIds)
    const kept = this.keptWithout(new Set(tabIds))
    const approved = new DiscardedEdits(lost)
    for (const resource of lost) {
      if (!hasUnsavedResourceChangesNow(resource)) continue
      // Someone can edit a file while the ones before it are read again.
      if (!approved.includes(resource) || !(await this.resources.discard([resource], kept)))
        discarded = false
    }
    return discarded
  }

  get(tabId: string, tab?: IdeTab): TabInstance | undefined {
    const instance = this.sessionOf(tabId)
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
    const session = this.slots.get(tabId)?.session
    // First, so that what still loads for the tab is dropped. If the tab is open and only gets
    // another session, for example after a rename, its files count as shown from here on.
    this.slots.delete(tabId)
    const before = this.closing.get(tabId)
    if (!session) return before ?? Promise.resolve()
    const closing = Promise.all([before, this.closeSession(session)])
      .then(() => {})
      .finally(() => {
        if (this.closing.get(tabId) === closing) this.closing.delete(tabId)
      })
    this.closing.set(tabId, closing)
    return closing
  }

  private async closeSession({ instance, handles }: TabSession): Promise<void> {
    const failures: unknown[] = []
    for (const handle of handles)
      for (const settle of [
        () => flushResourceWork(handle.resource),
        () => handle.resource.close?.()
      ])
        try {
          // Another tab can open the file while its work finishes.
          if (handle.isLast()) await settle()
        } catch (error) {
          failures.push(error)
        }
    try {
      instance.dispose()
    } catch (error) {
      failures.push(error)
    }
    if (failures.length === 1) throw failures[0]
    if (failures.length) throw new AggregateError(failures, 'Could not close tab resources')
  }

  save(tabId: string): Promise<boolean> {
    return this.resources.save(this.editableResources(tabId))
  }

  /** Explicit user revert reloads shared sources for all their consumers. */
  revert(tabId: string): Promise<boolean> {
    return this.resources.revert(this.editableResources(tabId))
  }

  async clear(): Promise<void> {
    this.registryGeneration++
    const failures: unknown[] = []
    const closing = [...new Set([...this.slots.keys(), ...this.closing.keys()])].map(id =>
      this.close(id)
    )
    for (const result of await Promise.allSettled(closing)) {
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
    this.slots.clear()
    try {
      this.resources.clear()
    } catch (error) {
      failures.push(error)
    }
    if (failures.length === 1) throw failures[0]
    if (failures.length) throw new AggregateError(failures, 'Could not clear tab host')
  }
}
