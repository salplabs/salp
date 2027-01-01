import type { WorkspaceSources } from '@salplabs/ide-core/workspace'
import type { PaneCommands, EditorPaneHandle } from './editorRegistry'
import { createEffect, createSignal, runWithOwner, untrack } from '@solidjs/signals'
import { createLifetime } from '~/shared/owner'
import type { EditorGroupStore } from '~/workbench/tabs/ideGroups'
import { isSourceDocumentTab, type IdeTab } from '~/workbench/tabs/ideTabs'
import type { EditorDefinitionRegistry, EditorSession } from './editorDefinitions'
import { editorPanelWorkspaceKey } from '~/workbench/editorPanels/editorPanelLayoutCache'
import { normalizeDocumentPath } from './documentIdentity'
import { TabStateStore } from '~/workbench/tabs/tabState'
import { isUnsavedNow, UnsavedWork } from '~/workbench/recovery/unsavedWork'
import {
  editsFiles,
  isEditableTab,
  keepsSessionOnRename,
  tabIdentity,
  tabSourcePaths
} from '~/workbench/tabs/tabs'
import {
  EditorResourceRegistry,
  type EditorResourceHandle
} from '~/workbench/resources/editorResourceStore'
import type { AnyEditorResource, DocumentResource } from '~/workbench/resources/editorResources'
import { historyControllerFor } from '~/workbench/resources/editorResources'
import { releaseAll } from '~/workbench/resources/resourceOwnership'
import { flushResourceWork } from '~/workbench/resources/resourcePendingWork'

type TabSession = {
  instance: EditorSession
  handles: readonly EditorResourceHandle<AnyEditorResource>[]
}

/** What the host has for an open tab. The group store owns the tab itself. */
type TabSlot = {
  /** Missing while the editor loads. */
  session: TabSession | null
  files?: { release(): void }[]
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
  readonly unsavedWork: UnsavedWork
  private registry: EditorDefinitionRegistry | null
  private readonly definitionState = createSignal(0)
  readonly definitionRevision = this.definitionState[0]
  private registryGeneration = 0
  private pathRemapDepth = 0
  private adoptingReadonly = false
  private tabs: () => readonly IdeTab[] = () => []
  private pinConfiguredTab?: (tabId: string) => void
  private readonly panes = new Map<string, PaneCommands>()

  /** A moved tab can connect its new pane before the old one leaves. */
  connectPane(id: string, read: PaneCommands): () => void {
    this.panes.set(id, read)
    return () => {
      if (this.panes.get(id) === read) this.panes.delete(id)
    }
  }

  paneNow(id: string): EditorPaneHandle | null {
    return this.panes.get(id)?.() ?? null
  }

  *panesNow(): IterableIterator<EditorPaneHandle> {
    for (const read of this.panes.values()) {
      const pane = read()
      if (pane) yield pane
    }
  }

  private readonly slots = new Map<string, TabSlot>()
  /** Closed tabs whose files still finish their work. */
  private readonly closing = new Map<string, Promise<void>>()

  constructor(options?: {
    registry?: EditorDefinitionRegistry
    state?: TabStateStore
    resources?: EditorResourceRegistry
  }) {
    this.registry = options?.registry ?? null
    this.state = options?.state ?? new TabStateStore()
    this.resources = options?.resources ?? new EditorResourceRegistry()
    this.unsavedWork = new UnsavedWork(this.resources, {
      list: () => this.tabs(),
      find: id => this.tab(id),
      isEditable: isEditableTab,
      sessionResources: tab => this.sessionOf(tab.id)?.resources,
      sourcePaths: tab => this.sourcePaths(tab)
    })
    this.resources.onEdit = document => {
      // The first edit can precede publication of the dirty flag.
      if (!untrack(this.resources.unsaved).has(document)) this.pinViewsOf(document)
    }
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

  private sessionOf(tabId: string): EditorSession | undefined {
    return this.slots.get(tabId)?.session?.instance
  }

  private sessions(): EditorSession[] {
    return [...this.slots.values()].flatMap(({ session }) => session?.instance ?? [])
  }

  private tab(tabId: string): IdeTab | undefined {
    return this.sessionOf(tabId)?.tab ?? this.tabs().find(tab => tab.id === tabId)
  }

  configureTabs(
    tabs: () => readonly IdeTab[],
    groups?: Pick<EditorGroupStore, 'read' | 'pinTab'>
  ): void {
    this.tabs = tabs
    if (!groups) return
    this.pinConfiguredTab = id => groups.pinTab(id)
    this.lifetime.run(() =>
      createEffect(
        () => groups.read().tabs,
        tabs =>
          untrack(() => {
            if (this.resources.unsaved().size)
              for (const tab of tabs)
                if (tab.preview && this.isDirtyNow(tab.id)) groups.pinTab(tab.id)
          })
      )
    )
  }

  private pinViewsOf(resource: AnyEditorResource): void {
    for (const tab of this.tabs()) if (tab.preview) this.pinViewOf(tab, resource)
    if (!this.pinConfiguredTab)
      for (const { session } of this.slots.values())
        if (session?.instance.tab.preview) this.pinViewOf(session.instance.tab, resource)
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
    runWithOwner(null, () => this.definitionState[1](this.registryGeneration))
  }

  hasDefinition(kind: IdeTab['kind']): boolean {
    return this.registry?.list().some(definition => definition.kind === kind) ?? false
  }

  async prepare(tab: IdeTab): Promise<() => boolean> {
    const registry = this.registry
    const generation = this.registryGeneration
    const slot = this.slot(tab.id)
    if (!registry) throw new Error('Editor registry is not configured.')
    await registry.ensure?.(tab.kind)
    if (generation !== this.registryGeneration)
      throw new Error('Editor workspace changed while loading.')
    if (this.slots.get(tab.id) !== slot) throw new Error('Editor tab closed while loading.')
    registry.get(tab.kind)
    // Recheck at session creation too: close can run between promise resolution
    // and the pane's continuation, after the checks above have completed.
    return () => generation === this.registryGeneration && this.slots.get(tab.id) === slot
  }

  sourcePaths(tab: IdeTab): readonly string[] {
    const known = tabSourcePaths(tab)
    if (!known.length) return []
    const paths =
      this.sessionOf(tab.id)?.resources.flatMap(resource => resource.sourcePaths ?? []) ?? []
    return [...new Set([tab.path, ...(paths.length ? paths : known)])]
  }

  /** Before the session opens, only the tab knows its files. A resource can add more. */
  admit(tab: IdeTab): void {
    const slot = this.slot(tab.id)
    const previous = slot.files
    const editable = editsFiles(tab)
    const paths = slot.session
      ? slot.session.instance.resources.flatMap(resource =>
          resource.kind === 'binary' ? (resource.sourcePaths ?? []) : []
        )
      : tabSourcePaths(tab)
    slot.files = paths.map(path => this.resources.leaseFile(path, editable))
    if (previous) releaseAll(previous)
  }

  /** Navigation can represent related files without changing canonical save ownership. */
  representedPaths(tab: IdeTab): readonly string[] {
    const related =
      this.sessionOf(tab.id)?.resources.flatMap(resource => resource.navigationPaths?.() ?? []) ??
      []
    return [
      ...new Set(
        [...this.sourcePaths(tab), ...tabSourcePaths(tab), ...related, tab.groupMemberPath].filter(
          (path): path is string => !!path
        )
      )
    ]
  }

  /** A rename keeps mounted resources/history alive while their ownership metadata moves. */
  remapPaths(
    from: string,
    to: string,
    groups: EditorGroupStore,
    sources: WorkspaceSources,
    adoptReadonly = false
  ): void {
    this.pathRemapDepth++
    this.adoptingReadonly = adoptReadonly
    try {
      this.resources.moveFiles(from, to, adoptReadonly)
      groups.remapPath(from, to, adoptReadonly)
      this.state.movePlaces(from, to)
      for (const session of this.sessions()) {
        if (adoptReadonly || keepsSessionOnRename(session.tab))
          session.identity = tabIdentity(session.tab)
      }
    } finally {
      this.pathRemapDepth--
      this.adoptingReadonly = false
    }
    sources.remap(from, to)
  }

  private retainsDuringRename(tab: IdeTab): boolean {
    // Synchronous pane watchers see each reactive path write before the group store
    // returns. Keep opted-in sessions until their final identity is installed.
    return this.pathRemapDepth > 0 && (this.adoptingReadonly || keepsSessionOnRename(tab))
  }

  /** A renamed file keeps its state for the next session. Anything else starts afresh. */
  private dropState(old: EditorSession, tab: IdeTab): void {
    const document = isSourceDocumentTab(tab) && this.resources.documentAt(tab.path)
    if (document && old.definition.kind === tab.kind && old.resources.includes(document))
      this.state.handOver(tab.id)
    else this.state.remove(tab.id)
  }

  identity(tab: IdeTab): string {
    return tabIdentity(tab)
  }

  acquire(tab: IdeTab): EditorSession {
    const slot = this.slot(tab.id)
    const existing = slot.session?.instance
    const identity = tabIdentity(tab)
    // Reactive callers may supply a new proxy for the same logical tab. Object
    // identity is therefore not a safe lifetime boundary. Conversely, the
    // same id can be reused for a different document or editor kind, which
    // must dispose the old controller and reset its view state.
    if (existing && this.isFor(existing, tab)) {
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
      if (tab.readonly) owner.run(() => this.resources.file(tab.path, true))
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
    const history = editsFiles(tab)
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
    const instance: EditorSession = {
      tab,
      identity,
      workspaceKey: editorPanelWorkspaceKey(this.resources.services.project),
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
        if (slot.session?.instance === instance) slot.session = null
        releaseAll([...resourceHandles, { release: () => owner.dispose() }])
      }
    }
    slot.session = { instance, handles: resourceHandles }
    this.admit(tab)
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
    return this.editableResources(tabId).some(isUnsavedNow)
  }

  /** The tab's text files with unsaved edits, those its studio changes beside its own included. */
  unsavedDocuments(tabId: string): DocumentResource[] {
    return this.unsavedWork
      .filesNow({ editedBy: tabId })
      .filter((file): file is DocumentResource => file.kind === 'document')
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

  private isFor(instance: EditorSession, tab: IdeTab): boolean {
    return instance.identity === tabIdentity(tab) || this.retainsDuringRename(tab)
  }

  /** The session of a tab. With `tab`, only if it belongs to what that shows now. */
  get(tabId: string, tab?: IdeTab): EditorSession | undefined {
    const instance = this.sessionOf(tabId)
    return instance && (!tab || this.isFor(instance, tab)) ? instance : undefined
  }

  /** Closes the session of what the tab showed before. A tab keeps its id when that changes. */
  closeReplaced(tab: IdeTab): void {
    const instance = this.sessionOf(tab.id)
    if (!instance || this.isFor(instance, tab)) return
    this.dropState(instance, tab)
    void this.close(tab.id)
  }

  whenClosed(tabId: string): Promise<void> {
    return this.closing.get(tabId) ?? Promise.resolve()
  }

  release(tabId: string) {
    void this.closeSessionOf(tabId)
  }

  /**
   * Await resource flush/close for a tab session, then release handles.
   * Shared resources are only closed when this tab holds the last reference.
   * Concurrent closes for the same tab share one promise.
   */
  close(tabId: string): Promise<void> {
    return this.closeSessionOf(
      tabId,
      this.tabs().find(tab => tab.id === tabId)
    )
  }

  private closeSessionOf(tabId: string, remaining?: IdeTab): Promise<void> {
    const slot = this.slots.get(tabId)
    const session = slot?.session
    // First, so that what still loads for the tab is dropped. If the tab is open and only gets
    // another session, for example after a rename, its files count as shown from here on.
    this.panes.delete(tabId)
    this.slots.delete(tabId)
    if (remaining && slot) this.admit(remaining)
    if (slot?.files) releaseAll(slot.files)
    const before = this.closing.get(tabId)
    if (!session) return before ?? Promise.resolve()
    if (editsFiles(session.instance.tab)) {
      for (const resource of session.instance.resources) this.resources.releaseBackground(resource)
    }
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
    for (const handle of handles) {
      if (handle.references() !== 1) continue
      try {
        await flushResourceWork(handle.resource)
      } catch (error) {
        failures.push(error)
      }
      // A new lease or an unsaved edit may have arrived during the flush.
      try {
        if (handle.isLast()) await handle.resource.close?.()
      } catch (error) {
        failures.push(error)
      }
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
      this.closeSessionOf(id)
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
    this.panes.clear()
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
