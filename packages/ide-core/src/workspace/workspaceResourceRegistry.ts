import { mapConcurrent } from '@salplabs/task-queue'
import {
  ResourceTransactions,
  type ResourceTransaction,
  type TransactionResource
} from './resourceTransactions'
import { isPathInside } from './workspaceSources'
/** Structural resource contract: concrete values and reactive primitives stay in adapters. */
export type WorkspaceResource = {
  readonly kind: string
  readonly identity: string
  readonly sourcePaths?: readonly string[]
  /** Admit a rename before disk effects; an optional reservation releases after remap or failure. */
  prepareRename?(from: string, to: string): undefined | (() => void)
  readonly revision: { readonly value: number }
  readonly dirty: { readonly value: boolean }
  /** Authoritative command query; a reactive projection may not have settled yet. */
  hasUnsavedChangesNow?(): boolean
  readonly sourceConflict?: { readonly value: boolean }
  readonly conflict?: { readonly value: boolean }
  /**
   * Drops the edits before closing, except in the files that are in `kept`, which other editors
   * show. Unlike `revert`, it also works when the file was deleted.
   */
  discard?(kept?: ReadonlySet<WorkspaceResource>): Promise<boolean>
  transactionEntries?: TransactionResource['transactionEntries']
  setTransactionOwner?(owner: ResourceTransactions): void
  dispose(): void
}

type EditableWorkspaceResource = WorkspaceResource & {
  markClean(): void
  save(): Promise<boolean>
  revert(): Promise<boolean>
}

type WorkspaceResourceRegistryPorts = {
  normalizePath(path: string): string
  /** Publish membership after canonical inventory changes; values stay opaque. */
  inventoryChanged?(): void
  /** The files of tabs without a session, whose resources stay open for them. */
  openPaths?(): Iterable<string>
}

type EditorResourceFactory<T extends WorkspaceResource> = () => T

type ResourceEntry<TResource extends WorkspaceResource> = {
  identity: string
  resource: TResource
  references: number
  /** Opened without a tab. It stays until `drop`. */
  kept: boolean
  /** What `indexedPaths` was made of. */
  sourcePaths: readonly string[]
  indexedPaths: Set<string>
  dynamicPaths: boolean
  disposed: boolean
}

export type EditorResourceHandle<T extends WorkspaceResource> = {
  readonly resource: T
  /** Live reference count for the shared registry entry (includes this handle). */
  references(): number
  /** Whether the resource closes with this handle, because nothing else needs it. */
  isLast(): boolean
  release(): void
}

const SAVE_ALL_CONCURRENCY = 8

/**
 * Knows every open file of the workspace, text and binary. A resource stays open while something
 * has a handle of it, a tab without a session shows one of its files, it was opened with `keep`,
 * or its unsaved changes or shared undo steps are still needed.
 */
export class WorkspaceResourceRegistry<TResource extends WorkspaceResource = WorkspaceResource> {
  transactions = new ResourceTransactions(() => this.scheduleCollection())
  private persisting = 0
  private collecting = false
  private readonly released = new Set<ResourceEntry<TResource>>()
  private collectionQueued = false
  private readonly entries = new Map<string, ResourceEntry<TResource>>()
  private readonly pathIndex = new Map<string, Set<ResourceEntry<TResource>>>()
  private readonly dynamicEntries = new Set<ResourceEntry<TResource>>()

  constructor(private readonly ports: WorkspaceResourceRegistryPorts) {}

  acquire<T extends TResource>(
    identity: string,
    factory: EditorResourceFactory<T>
  ): EditorResourceHandle<T> {
    const entry = this.entries.get(identity) ?? this.addEntry(identity, factory())
    entry.references++
    let released = false
    return {
      resource: entry.resource as T,
      references: () => entry.references,
      isLast: () =>
        !released &&
        entry.references === 1 &&
        !entry.kept &&
        !this.shownEntries().has(entry) &&
        !sharesUndo(entry),
      release: () => {
        if (released) return
        released = true
        if (entry.disposed) return
        entry.references--
        if (entry.references === 0) this.collectUnreferenced(entry)
      }
    }
  }

  /** Keeps a resource open that no tab shows yet, until `drop`. */
  keep(resource: TResource): void {
    const entry = this.entries.get(resource.identity)
    if (entry) entry.kept = true
  }

  /**
   * The last tab with this file closed, or the file was deleted. Closes its resource with unsaved
   * changes, unless something else still uses it. Ask the user before.
   */
  drop(path: string): void {
    const dropped = this.entriesAt(path)
    for (const entry of dropped) entry.kept = false
    if (dropped.length) this.collectUnreferenced(...dropped)
  }

  /**
   * What tabs without a session keep open: documents, and everything with unsaved changes. Their
   * sessions read clean binary files again, and collections are only open along with a session.
   */
  private shownEntries(): Set<ResourceEntry<TResource>> {
    const shown = new Set<ResourceEntry<TResource>>()
    for (const path of this.ports.openPaths?.() ?? [])
      for (const entry of this.entriesAt(path)) {
        const { resource } = entry
        if (
          resource.kind === 'document' ||
          (resource.kind !== 'collection' && hasUnsavedResourceChangesNow(resource))
        )
          shown.add(entry)
      }
    return shown
  }

  list(): TResource[] {
    return [...this.entries.values()].map(entry => entry.resource)
  }

  forPath(path: string | null | undefined): TResource[] {
    return path ? this.entriesAt(path).map(entry => entry.resource) : []
  }

  /** Everything open from a file, or from a folder and the folders in it. */
  within(path: string): TResource[] {
    this.refreshDynamicEntries()
    return [...this.entries.values()]
      .filter(entry => [...entry.indexedPaths].some(file => isPathInside(file, path)))
      .map(entry => entry.resource)
  }

  private entriesAt(path: string): ResourceEntry<TResource>[] {
    const normalized = this.ports.normalizePath(path)
    if (!normalized) return []
    this.refreshDynamicEntries()
    return [...(this.pathIndex.get(normalized) ?? [])]
  }

  /** Save All calls save for each file. Collect once, including after a partial failure. */
  private async persist<T>(work: () => Promise<T>): Promise<T> {
    this.persisting++
    try {
      return await work()
    } finally {
      if (--this.persisting === 0) this.collectUnreferenced()
    }
  }

  /** Save every dirty editable resource in the supplied session or store. */
  save(resources: readonly TResource[] = this.list()): Promise<boolean> {
    return this.persist(async () => {
      let saved = false
      for (const resource of resources) {
        if (!isEditableResource(resource)) continue
        if (await resource.save()) saved = true
      }
      return saved
    })
  }

  /** Persist visible and background owners once, continuing after individual failures. */
  saveAll(assertCurrent: () => void = () => {}): Promise<void> {
    return this.persist(async () => {
      // Collections aggregate child saves; each canonical resource persists once.
      const resources = this.list().filter(resource => resource.kind !== 'collection')
      const failures = await mapConcurrent(resources, SAVE_ALL_CONCURRENCY, async resource => {
        assertCurrent()
        if (!isEditableResource(resource) || !hasUnsavedResourceChangesNow(resource)) return null
        let failure: { error: unknown } | null = null
        try {
          const revision = revisionNow(resource)
          await this.save([resource])
          // Edits made during the save stay unsaved, as after saving a single file.
          if (hasUnsavedResourceChangesNow(resource) && revisionNow(resource) === revision)
            throw new Error(
              `Unsaved changes remain: ${resource.sourcePaths?.[0] ?? resource.identity}`
            )
        } catch (error) {
          failure = { error }
        }
        assertCurrent()
        return failure
      })
      const errors = failures.flatMap(failure => (failure ? [failure.error] : []))
      if (errors.length) throw new AggregateError(errors, 'Could not save all workspace resources')
    })
  }

  /** Revert every editable resource in the supplied session or store. */
  revert(resources: readonly TResource[] = this.list()): Promise<boolean> {
    return this.persist(async () => {
      let reverted = false
      for (const resource of resources) {
        if (!isEditableResource(resource)) continue
        if (await resource.revert()) reverted = true
      }
      return reverted
    })
  }

  /** Every exclusive resource must authorize close; one revert cannot mask another failure. */
  discard(
    resources: readonly TResource[],
    kept?: ReadonlySet<WorkspaceResource>
  ): Promise<boolean> {
    return this.persist(async () => {
      let discarded = true
      for (const resource of resources) {
        if (isEditableResource(resource) && !(await discardChanges(resource, kept)))
          discarded = false
      }
      return discarded
    })
  }

  clear(): void {
    this.transactions.close()
    this.transactions = new ResourceTransactions(() => this.scheduleCollection())
    const errors: unknown[] = []
    const entries = [...this.entries.values()]
    // Detach the batch up front: cleanup stays linear and a reentrant acquire
    // cannot be mistaken for one of the entries being released.
    this.entries.clear()
    this.pathIndex.clear()
    this.dynamicEntries.clear()
    this.ports.inventoryChanged?.()
    for (const entry of entries) {
      try {
        this.disposeEntry(entry)
      } catch (error) {
        errors.push(error)
      }
    }
    if (errors.length === 1) throw errors[0]
    if (errors.length) throw new AggregateError(errors, 'Could not dispose workspace resources')
  }

  private scheduleCollection(): void {
    if (this.collectionQueued) return
    this.collectionQueued = true
    queueMicrotask(() => {
      this.collectionQueued = false
      this.collectUnreferenced()
    })
  }

  /**
   * A closed file stays while a file that is still used can undo or redo a step with it, or while
   * it has changes to save. Shared undo can make them after the close, when no tab asks any more.
   * Closing settles the changes of the `released` files themselves.
   */
  private collectUnreferenced(...released: ResourceEntry<TResource>[]): void {
    for (const entry of released) this.released.add(entry)
    if (this.collecting) return
    this.collecting = true
    try {
      // Closing a collection releases its files.
      do {
        const settled = new Set(this.released)
        this.released.clear()
        this.disposeUnused(settled)
      } while (this.released.size)
    } finally {
      this.released.clear()
      this.collecting = false
    }
  }

  private disposeUnused(settled: ReadonlySet<ResourceEntry<TResource>>): void {
    const byResource = new Map([...this.entries.values()].map(entry => [entry.resource, entry]))
    const shown = this.shownEntries()
    const retained = new Set(
      [...byResource.values()].filter(
        entry =>
          entry.references > 0 ||
          entry.kept ||
          shown.has(entry) ||
          (!settled.has(entry) && hasUnsavedResourceChangesNow(entry.resource))
      )
    )
    const visited = new Set<ResourceTransaction>()
    for (const entry of retained) {
      for (const step of sharedSteps(entry.resource)) {
        if (step.isForgotten || visited.has(step)) continue
        visited.add(step)
        for (const member of step.members) {
          const peer = byResource.get(member as unknown as TResource)
          if (peer) retained.add(peer)
        }
      }
    }
    for (const entry of byResource.values()) if (!retained.has(entry)) this.disposeEntry(entry)
  }

  private disposeEntry(entry: ResourceEntry<TResource>): void {
    if (entry.disposed) return
    entry.disposed = true
    entry.references = 0
    this.unindexEntry(entry)
    if (this.entries.get(entry.identity) === entry) this.entries.delete(entry.identity)
    this.ports.inventoryChanged?.()
    entry.resource.dispose()
  }

  private addEntry(identity: string, resource: TResource): ResourceEntry<TResource> {
    const entry: ResourceEntry<TResource> = {
      identity,
      resource,
      references: 0,
      kept: false,
      disposed: false,
      sourcePaths: [],
      indexedPaths: new Set(),
      dynamicPaths: Boolean(Object.getOwnPropertyDescriptor(resource, 'sourcePaths')?.get)
    }
    resource.setTransactionOwner?.(this.transactions)
    this.entries.set(identity, entry)
    this.indexEntry(entry)
    this.ports.inventoryChanged?.()
    return entry
  }

  private refreshDynamicEntries(): void {
    for (const entry of this.dynamicEntries) this.indexEntry(entry)
  }

  private indexEntry(entry: ResourceEntry<TResource>): void {
    const paths = entry.resource.sourcePaths ?? []
    if (entry.dynamicPaths) {
      // Every lookup asks all of these, and nearly none has moved.
      if (this.dynamicEntries.has(entry) && samePaths(entry.sourcePaths, paths)) return
      this.dynamicEntries.add(entry)
      // A copy, because the resource may change its own.
      entry.sourcePaths = [...paths]
    }
    const nextPaths = new Set(paths.map(path => this.ports.normalizePath(path)).filter(Boolean))
    for (const path of entry.indexedPaths) {
      if (nextPaths.has(path)) continue
      const entries = this.pathIndex.get(path)
      entries?.delete(entry)
      if (entries?.size === 0) this.pathIndex.delete(path)
    }
    for (const path of nextPaths) {
      if (entry.indexedPaths.has(path)) continue
      const entries = this.pathIndex.get(path) ?? new Set<ResourceEntry<TResource>>()
      entries.add(entry)
      this.pathIndex.set(path, entries)
    }
    entry.indexedPaths = nextPaths
  }

  private unindexEntry(entry: ResourceEntry<TResource>): void {
    for (const path of entry.indexedPaths) {
      const entries = this.pathIndex.get(path)
      entries?.delete(entry)
      if (entries?.size === 0) this.pathIndex.delete(path)
    }
    entry.indexedPaths.clear()
    this.dynamicEntries.delete(entry)
  }
}

/** The undo steps of a resource that changed other files too. */
function sharedSteps(resource: WorkspaceResource): ResourceTransaction[] {
  return (['undo', 'redo'] as const)
    .flatMap(direction => resource.transactionEntries?.(direction) ?? [])
    .filter(({ members }) => members.size > 1)
}

function sharesUndo({ resource }: { resource: WorkspaceResource }): boolean {
  return sharedSteps(resource).length > 0
}

function samePaths(left: readonly string[], right: readonly string[]): boolean {
  if (left.length !== right.length) return false
  for (let i = 0; i < left.length; i++) if (left[i] !== right[i]) return false
  return true
}

function isEditableResource<T extends WorkspaceResource>(
  resource: T
): resource is T & EditableWorkspaceResource {
  return (
    resource.kind === 'document' ||
    resource.kind === 'binary' ||
    resource.kind === 'collection' ||
    resource.kind === 'retained'
  )
}

/** Drops the edits of a resource that is about to close. Returns whether none are left. */
export async function discardChanges(
  resource: Pick<
    EditableWorkspaceResource,
    'discard' | 'revert' | 'dirty' | 'hasUnsavedChangesNow'
  >,
  kept?: ReadonlySet<WorkspaceResource>
): Promise<boolean> {
  if (resource.discard) return resource.discard(kept)
  await resource.revert()
  return !hasUnsavedResourceChangesNow(resource)
}

/** The current revision. The signal of a resource can still have the one before it. */
export function revisionNow(resource: Pick<WorkspaceResource, 'revision'>): number {
  const { snapshot } = resource as { snapshot?(): { revision?: number } }
  return snapshot?.().revision ?? resource.revision.value
}

/** Prefer canonical command state over an asynchronously settled presentation. */
export function hasUnsavedResourceChangesNow(
  resource: Pick<WorkspaceResource, 'hasUnsavedChangesNow' | 'dirty'>
): boolean {
  return resource.hasUnsavedChangesNow?.() ?? resource.dirty.value
}
