import type { EditorCatalog } from './editorCatalog'
import type { PaneCommands, EditorPaneHandle } from './editorRegistry'
import { createEffect, untrack } from '@solidjs/signals'
import { createLifetime } from '~/shared/owner'
import type { EditorGroupStore } from '~/workbench/tabs/editorGroups'
import { isSourceDocumentTab, type EditorTab } from '~/workbench/tabs/editorTabs'
import type { EditorSession } from './editorDefinitions'
import { editorPanelWorkspaceKey } from '~/workbench/editorPanels/editorPanelLayoutCache'
import { normalizeDocumentPath } from './documentIdentity'
import { TabStateStore } from '~/workbench/tabs/tabState'
import { isUnsavedNow, UnsavedWork } from '~/workbench/recovery/unsavedWork'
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
  private workspaceGeneration = 0
  private tabs: () => readonly EditorTab[] = () => []
  private groups?: EditorGroupStore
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

  constructor(
    readonly editors: EditorCatalog,
    options?: {
      state?: TabStateStore
      resources?: EditorResourceRegistry
    }
  ) {
    this.state = options?.state ?? new TabStateStore()
    this.resources = options?.resources ?? new EditorResourceRegistry()
    this.unsavedWork = new UnsavedWork(this.resources, {
      list: () => this.tabs(),
      find: id => this.tab(id),
      isEditable: this.editors.tabs.isEditableTab,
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

  private tab(tabId: string): EditorTab | undefined {
    return this.sessionOf(tabId)?.tab ?? this.tabs().find(tab => tab.id === tabId)
  }

  configureTabs(groups: EditorGroupStore | (() => readonly EditorTab[])): void {
    if (typeof groups === 'function') {
      this.tabs = groups
      return
    }
    this.groups = groups
    this.tabs = () => groups.listTabs()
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
    if (!this.groups)
      for (const { session } of this.slots.values())
        if (session?.instance.tab.preview) this.pinViewOf(session.instance.tab, resource)
  }

  private pinViewOf(tab: EditorTab, resource: AnyEditorResource): void {
    if (!this.editors.tabs.isEditableTab(tab) || !this.resourcesOf(tab).includes(resource)) return
    // Before the flag changes, so that the layout notices.
    this.groups?.pinTab(tab.id)
    tab.preview = false
  }

  hasDefinition(kind: EditorTab['kind']): boolean {
    return this.editors.list().some(definition => definition.kind === kind)
  }

  async prepare(tab: EditorTab): Promise<() => boolean> {
    const generation = this.workspaceGeneration
    const slot = this.slot(tab.id)
    await this.editors.ensure(tab.kind)
    if (generation !== this.workspaceGeneration)
      throw new Error('Editor workspace changed while loading.')
    if (this.slots.get(tab.id) !== slot) throw new Error('Editor tab closed while loading.')
    this.editors.get(tab.kind)
    // Recheck at session creation too: close can run between promise resolution
    // and the pane's continuation, after the checks above have completed.
    return () => generation === this.workspaceGeneration && this.slots.get(tab.id) === slot
  }

  sourcePaths(tab: EditorTab): readonly string[] {
    const known = this.editors.tabs.tabSourcePaths(tab)
    if (!known.length) return []
    const paths =
      this.sessionOf(tab.id)?.resources.flatMap(resource => resource.sourcePaths ?? []) ?? []
    return [...new Set([tab.path, ...(paths.length ? paths : known)])]
  }

  /**
   * Keeps the files of a tab open until it closes. Its session can open some of them later, like the
   * animation of a model, and a resource can add more.
   */
  admit(tab: EditorTab): void {
    const slot = this.slot(tab.id)
    const previous = slot.files
    const editable = this.editors.tabs.editsFiles(tab)
    const paths = new Set(this.editors.tabs.tabSourcePaths(tab))
    for (const resource of slot.session?.instance.resources ?? [])
      if (resource.kind === 'binary') for (const path of resource.sourcePaths ?? []) paths.add(path)
    slot.files = [...paths].map(path => this.resources.leaseFile(path, editable))
    if (previous) releaseAll(previous)
  }

  /** Navigation can represent related files without changing canonical save ownership. */
  representedPaths(tab: EditorTab): readonly string[] {
    const related =
      this.sessionOf(tab.id)?.resources.flatMap(resource => resource.navigationPaths?.() ?? []) ??
      []
    return [
      ...new Set(
        [
          ...this.sourcePaths(tab),
          ...this.editors.tabs.tabSourcePaths(tab),
          ...related,
          tab.groupMemberPath
        ].filter((path): path is string => !!path)
      )
    ]
  }

  refreshSessionIdentities(adoptReadonly: boolean): void {
    for (const session of this.sessions()) {
      if (adoptReadonly || this.editors.tabs.keepsSessionOnRename(session.tab))
        session.identity = this.editors.tabs.tabIdentity(session.tab)
    }
  }

  /** A renamed file keeps its state for the next session. Anything else starts afresh. */
  private dropState(old: EditorSession, tab: EditorTab): void {
    const document = isSourceDocumentTab(tab) && this.resources.documentAt(tab.path)
    if (document && old.definition.kind === tab.kind && old.resources.includes(document))
      this.state.handOver(tab.id)
    else this.state.remove(tab.id)
  }

  identity(tab: EditorTab): string {
    return this.editors.tabs.tabIdentity(tab)
  }

  acquire(tab: EditorTab): EditorSession {
    const slot = this.slot(tab.id)
    const existing = slot.session?.instance
    const identity = this.editors.tabs.tabIdentity(tab)
    // Reactive callers may supply a new proxy for the same logical tab. Object
    // identity is therefore not a safe lifetime boundary. Conversely, the
    // same id can be reused for a different document or editor kind, which
    // must dispose the old controller and reset its view state.
    if (existing && this.isFor(existing, tab)) {
      existing.tab = tab
      if (this.isDirtyNow(tab.id)) tab.preview = false
      return existing
    }
    const definition = this.editors.get(tab.kind)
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
        place: isSourceDocumentTab(tab) ? tab : undefined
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
    const history = this.editors.tabs.editsFiles(tab)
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
  private resourcesOf(tab: EditorTab): readonly AnyEditorResource[] {
    return (
      this.sessionOf(tab.id)?.resources ?? [
        ...new Set(this.sourcePaths(tab).flatMap(path => this.resources.forPath(path)))
      ]
    )
  }

  private editableResources(tabId: string): readonly AnyEditorResource[] {
    const tab = this.tab(tabId)
    return tab && this.editors.tabs.isEditableTab(tab) ? this.resourcesOf(tab) : []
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
    if (!tab || !this.editors.tabs.isEditableTab(tab)) return false
    return instance
      ? instance.resources.some(resource => unsaved().has(resource))
      : this.sourcePaths(tab).some(path => unsavedPaths[normalizeDocumentPath(path)])
  }

  private isFor(instance: EditorSession, tab: EditorTab): boolean {
    return instance.identity === this.editors.tabs.tabIdentity(tab)
  }

  /** The session of a tab. With `tab`, only if it belongs to what that shows now. */
  get(tabId: string, tab?: EditorTab): EditorSession | undefined {
    const instance = this.sessionOf(tabId)
    return instance && (!tab || this.isFor(instance, tab)) ? instance : undefined
  }

  /** Closes the session of what the tab showed before. A tab keeps its id when that changes. */
  closeReplaced(tab: EditorTab): void {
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

  private closeSessionOf(tabId: string, remaining?: EditorTab): Promise<void> {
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
    if (this.editors.tabs.editsFiles(session.instance.tab)) {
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
    const failures: unknown[] = []
    try {
      this.groups?.clear()
    } catch (error) {
      failures.push(error)
    }
    this.workspaceGeneration++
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
      releaseAll([
        { release: () => this.resources.clear() },
        { release: () => this.state.clear() },
        { release: () => this.resources.retireServices() }
      ])
    } catch (error) {
      failures.push(error)
    }
    if (failures.length === 1) throw failures[0]
    if (failures.length) throw new AggregateError(failures, 'Could not clear tab host')
  }
}
