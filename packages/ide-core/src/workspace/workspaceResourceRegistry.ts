import { mapConcurrent } from '@salplabs/task-queue'
import {
  ResourceTransactions,
  type ResourceTransaction,
  type TransactionResource
} from './resourceTransactions'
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
  hasUnsavedChanges?(): boolean
  readonly sourceConflict?: { readonly value: boolean }
  readonly conflict?: { readonly value: boolean }
  /** Close-discard policy for retained state that need not reload storage. */
  discard?(): Promise<boolean>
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
}

type EditorResourceFactory<T extends WorkspaceResource> = () => T

type ResourceEntry<TResource extends WorkspaceResource> = {
  resource: TResource
  references: number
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
  release(): void
}

const SAVE_ALL_CONCURRENCY = 8

/**
 * Workspace-wide owner of editable resource sharing and lifetime. Views
 * can release a file while unsaved changes or shared history still need it.
 */
export class WorkspaceResourceRegistry<TResource extends WorkspaceResource = WorkspaceResource> {
  transactions = new ResourceTransactions(() => this.scheduleCollection())
  private persisting = 0
  private collecting = false
  private collectionQueued = false
  private readonly entries: Map<string, ResourceEntry<TResource>>
  /** Lifetime ownership survives removal/replacement of an identity index key. */
  private readonly ownedEntries: Map<ResourceEntry<TResource>, true>
  private readonly pathIndex = new Map<string, Set<ResourceEntry<TResource>>>()
  private readonly dynamicEntries = new Set<ResourceEntry<TResource>>()

  constructor(private readonly ports: WorkspaceResourceRegistryPorts) {
    const entries = new Map<string, ResourceEntry<TResource>>()
    this.entries = entries
    const owned = new Map<ResourceEntry<TResource>, true>()
    this.ownedEntries = owned
  }

  acquire<T extends TResource>(
    identity: string,
    factory: EditorResourceFactory<T>
  ): EditorResourceHandle<T> {
    this.refreshDynamicEntries()
    let existing = this.entries.get(identity)
    if (existing && !this.entryMatchesDocumentIdentity(existing, identity)) {
      // Dynamic document paths can leave their original identity key behind
      // after a rename. That stale key must not capture a newly-created file
      // at the old path.
      this.entries.delete(identity)
      existing = undefined
    }
    existing ??= this.findMovedDocument(identity)
    const entry: ResourceEntry<TResource> = existing ?? this.createEntry(factory())
    if (!existing) {
      entry.resource.setTransactionOwner?.(this.transactions)
      this.ownedEntries.set(entry, true)
      this.entries.set(identity, entry)
      this.indexEntry(entry)
      this.ports.inventoryChanged?.()
    } else if (this.entries.get(identity) !== entry) {
      // Re-key a moved document once its new identity is acquired. Resource
      // handles retain the entry itself, so removing the obsolete key is safe.
      for (const [entryKey, current] of this.entries) {
        if (current === entry) this.entries.delete(entryKey)
      }
      this.entries.set(identity, entry)
    }
    entry.references++
    let released = false
    return {
      resource: entry.resource as T,
      references: () => entry.references,
      release: () => {
        if (released) return
        released = true
        if (entry.disposed) return
        entry.references--
        if (entry.references > 0) return
        if (!entry.resource.transactionEntries) this.disposeEntry(entry)
        this.collectUnreferenced(entry)
      }
    }
  }

  list(): TResource[] {
    return [...this.ownedEntries.keys()].map(entry => entry.resource)
  }

  forPath(path: string | null | undefined): TResource[] {
    const normalized = path ? this.ports.normalizePath(path) : ''
    if (!normalized) return []
    this.refreshDynamicEntries()
    const entries = this.pathIndex.get(normalized)
    return entries ? [...entries].map(entry => entry.resource) : []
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
        if (!isEditableResource(resource) || !hasUnsavedResourceChanges(resource)) return null
        let failure: { error: unknown } | null = null
        try {
          await this.save([resource])
          if (hasUnsavedResourceChanges(resource))
            throw new Error(`Unsaved changes remain: ${resource.identity}`)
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
  discard(resources: readonly TResource[]): Promise<boolean> {
    return this.persist(async () => {
      let discarded = true
      for (const resource of resources) {
        if (!isEditableResource(resource)) continue
        if (resource.discard) {
          if (!(await resource.discard())) discarded = false
        } else {
          await resource.revert()
          if (hasUnsavedResourceChanges(resource)) discarded = false
        }
      }
      return discarded
    })
  }

  clear(): void {
    this.transactions.close()
    this.transactions = new ResourceTransactions(() => this.scheduleCollection())
    const errors: unknown[] = []
    const entries = [...this.ownedEntries.keys()]
    // Detach the batch up front: cleanup stays linear and a reentrant acquire
    // cannot be mistaken for one of the entries being released.
    this.entries.clear()
    this.ownedEntries.clear()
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

  private hasUnreferenced(): boolean {
    for (const entry of this.ownedEntries.keys()) if (entry.references <= 0) return true
    return false
  }

  private collectUnreferenced(released?: ResourceEntry<TResource>): void {
    if (this.collecting || !this.hasUnreferenced()) return
    this.collecting = true
    try {
      const byResource = new Map(
        [...this.ownedEntries.keys()].map(entry => [entry.resource, entry])
      )
      // Closing a view already settled its own changes. Shared undo can dirty a file
      // after that close, when there is no longer a tab to ask about it.
      const retained = new Set(
        [...byResource.values()].filter(
          entry =>
            entry.references > 0 ||
            (entry !== released && hasUnsavedResourceChanges(entry.resource))
        )
      )
      const visited = new Set<ResourceTransaction>()
      for (const entry of retained) {
        const transactions = [
          ...(entry.resource.transactionEntries?.('undo') ?? []),
          ...(entry.resource.transactionEntries?.('redo') ?? [])
        ]
        for (const transaction of transactions) {
          if (transaction.members.size < 2 || visited.has(transaction)) continue
          visited.add(transaction)
          if (
            ![...transaction.members].every(member =>
              [...member.transactionEntries('undo'), ...member.transactionEntries('redo')].includes(
                transaction
              )
            )
          )
            continue
          for (const member of transaction.members) {
            const peer = byResource.get(member as unknown as TResource)
            if (peer) retained.add(peer)
          }
        }
      }
      for (const entry of byResource.values()) if (!retained.has(entry)) this.disposeEntry(entry)
    } finally {
      this.collecting = false
    }
  }

  private disposeEntry(entry: ResourceEntry<TResource>): void {
    if (entry.disposed) return
    entry.disposed = true
    entry.references = 0
    this.ownedEntries.delete(entry)
    this.unindexEntry(entry)
    for (const [key, current] of this.entries) {
      if (current === entry) this.entries.delete(key)
    }
    this.ports.inventoryChanged?.()
    entry.resource.dispose()
  }

  private findMovedDocument(identity: string): ResourceEntry<TResource> | undefined {
    // Whatever its parser was before the file moved, a path has one text and one history.
    const match = /^document:[^:]+:(.+)$/.exec(identity)
    if (!match) return undefined
    const path = this.ports.normalizePath(match[1]!)
    return [...(this.pathIndex.get(path) ?? [])].find(entry => entry.resource.kind === 'document')
  }

  private entryMatchesDocumentIdentity(entry: ResourceEntry<TResource>, identity: string): boolean {
    const match = /^document:[^:]+:(.+)$/.exec(identity)
    if (!match) return true
    return entry.indexedPaths.has(this.ports.normalizePath(match[1]!))
  }

  private createEntry(resource: TResource): ResourceEntry<TResource> {
    return {
      resource,
      references: 0,
      disposed: false,
      sourcePaths: [],
      indexedPaths: new Set(),
      dynamicPaths: Boolean(Object.getOwnPropertyDescriptor(resource, 'sourcePaths')?.get)
    }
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

/** Prefer canonical command state over an asynchronously settled presentation. */
export function hasUnsavedResourceChanges(
  resource: Pick<WorkspaceResource, 'hasUnsavedChanges' | 'dirty'>
): boolean {
  return resource.hasUnsavedChanges?.() ?? resource.dirty.value
}
