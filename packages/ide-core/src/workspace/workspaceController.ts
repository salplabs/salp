import { mapConcurrent } from '@salplabs/task-queue'
import {
  captureOwnedOperation,
  OperationRetiredError,
  type CapturedOperation,
  type OperationRetirement
} from './capturedOperation'
import {
  resourceHistory,
  type ResourceTransaction,
  type TransactionResource
} from './resourceTransactions'
export {
  WorkspaceResourceRegistry,
  type WorkspaceResource,
  type EditorResourceHandle
} from './workspaceResourceRegistry'
import { isPathInside, pathKey, WorkspaceSources } from './workspaceSources'
export { WorkspaceSources } from './workspaceSources'
/** In-process transaction snapshots; protocol adapters satisfy these structural ports. */
export type WorkspacePlanProgress = {
  phase: 'read' | 'plan' | 'publish'
  completed: number
  total: number
  path?: string
}
type WorkspaceSourceDocument = { path: string; source: string }
type WorkspaceSourceReplacement = {
  path: string
  before: string
  after: string
  replacements: number
}

/** Structural port implemented by editor resources, with no dependency on Vue. */
export interface WorkspaceDocument extends TransactionResource {
  createTransaction(scope?: object): ResourceTransaction
  readonly source: { readonly value: string }
  readonly revision: { readonly value: number }
  flush(): Promise<void>
  canStageSource(revision: number): boolean
  stageSource(next: string, revision: number, transaction?: ResourceTransaction): boolean
  publishSource(): Promise<void>
}

export type WorkspaceControllerPorts = {
  isReadonly?(path: string): boolean
  resources(): ReadonlyArray<{
    readonly kind?: string
    readonly sourcePaths?: readonly string[]
    flush?(): Promise<void>
    holdSaves?(): Promise<() => void>
    prepareRename?(from: string, to: string): undefined | (() => void)
  }>
  /** Host-owned pane queues may need draining before the source flush. */
  flushResource?(resource: { flush?(): Promise<void> }): Promise<void>
  hasPendingResourceWork?(resource: { flush?(): Promise<void> }): boolean
  getDocument(path: string): WorkspaceDocument | undefined
  retainDocument(path: string, source: string): WorkspaceDocument
  readText(path: string): Promise<string>
  historyChanged?(): void
}

const PLAN_READ_CONCURRENCY = 16

type Edit = WorkspaceSourceReplacement & { revision: number; document: WorkspaceDocument }
type ReplacementPlanner<Query> = (
  query: Query,
  replacement: string,
  documents: WorkspaceSourceDocument[]
) => Promise<WorkspaceSourceReplacement[]>

/** Authored storage identity survives replacement of its build/language sessions. */
export type WorkspaceProjectIdentity = { readonly id: string; readonly fs: object }

export type WorkspaceOperation = CapturedOperation & { readonly sources: WorkspaceSources }

/** Project-scoped command owner. Resource mutations are staged atomically before publication. */
export class WorkspaceController {
  private sourceOwner = new WorkspaceSources()
  get sources(): WorkspaceSources {
    return this.sourceOwner
  }
  private readonly writes = new Map<string, Promise<unknown>>()
  private readonly storageEffects = new Set<Promise<unknown>>()
  private readonly storageWaiters = new Map<unknown[], 'storage' | 'flush'>()
  private storageGeneration = 0
  private generation = 0
  private activation = new AbortController()
  /** The registry owns the documents, including any peers still needed for undo. */
  private historyScope = new WeakSet<object>()
  private readonly historyDocuments = () =>
    this.ports
      .resources()
      .filter((resource): resource is WorkspaceDocument => this.historyScope.has(resource))

  private get history() {
    return resourceHistory(this.historyDocuments, this.historyScope)
  }
  private closed = false
  private projectOwner: WorkspaceProjectIdentity | null = null

  constructor(private readonly ports: WorkspaceControllerPorts) {}

  get authoredProject(): WorkspaceProjectIdentity | null {
    return this.projectOwner
  }

  /** Bind once per activation. A foreign filesystem must retire the controller first. */
  bindAuthoredProject(project: WorkspaceProjectIdentity): boolean {
    if (this.closed || !this.sourceOwner.active) return false
    this.projectOwner ??= Object.freeze({ id: project.id, fs: project.fs })
    return this.ownsAuthoredProject(project)
  }

  ownsAuthoredProject(project: WorkspaceProjectIdentity): boolean {
    return (
      !this.closed && this.projectOwner?.id === project.id && this.projectOwner.fs === project.fs
    )
  }

  /** Every adapter captures the same generation and source-lifetime admission. */
  captureOperation(
    ownsRequest: () => boolean = () => true,
    staleError: (retirement: OperationRetirement) => Error = retirement =>
      new OperationRetiredError(retirement, 'Workspace operation is stale'),
    options: { signal?: AbortSignal } = {}
  ): WorkspaceOperation {
    const generation = this.generation
    const operation = captureOwnedOperation({
      owner: this,
      generation,
      isCurrent: () => this.isGenerationCurrent(generation) && ownsRequest(),
      signal: options.signal
        ? AbortSignal.any([this.activation.signal, options.signal])
        : this.activation.signal,
      staleError
    })
    return Object.assign(operation, { sources: this.sourceOwner })
  }

  /**
   * Monotonic activation generation. Search and other observers must treat a
   * changed revision as stale for any in-flight work started under the prior value.
   */
  get revision(): number {
    return this.generation
  }

  /** Admission and completion of saved-file effects invalidate saved-content builds. */
  get storageRevision(): number {
    return this.storageGeneration
  }

  /** Reset releases command history and invalidates work belonging to the old project. */
  reset(reason: 'superseded' | 'disposed' = 'superseded'): void {
    this.activation.abort(new OperationRetiredError(reason, 'Workspace operation is stale'))
    this.activation = new AbortController()
    this.generation++
    this.storageGeneration++
    this.projectOwner = null
    this.sourceOwner.dispose()
    this.sourceOwner = new WorkspaceSources()
    this.writes.clear()
    this.storageEffects.clear()
    this.historyScope = new WeakSet<object>()
    this.ports.historyChanged?.()
  }

  close(): void {
    this.reset('disposed')
    this.closed = true
    this.activation.abort(new OperationRetiredError('disposed', 'Workspace operation is stale'))
    this.sourceOwner.dispose()
  }

  private isGenerationCurrent(generation: number): boolean {
    return !this.closed && generation === this.generation && this.sourceOwner.active
  }

  private assertCurrent(generation: number): void {
    if (!this.isGenerationCurrent(generation))
      throw new OperationRetiredError(
        this.closed ? 'disposed' : 'superseded',
        'Workspace operation is stale'
      )
  }

  /** Read canonical live text through the activation that started the operation. */
  async readText(path: string, readDisk: (path: string) => Promise<string>): Promise<string> {
    const generation = this.generation
    this.assertCurrent(generation)
    const document = this.ports.getDocument(path)
    await document?.flush()
    const source = document?.source.value ?? (await readDisk(path))
    this.assertCurrent(generation)
    return this.ports.getDocument(path)?.source.value ?? source
  }

  /** Serialize a physical write with every admitted operation on this authored path. */
  write<T>(path: string, operation: () => Promise<T>): Promise<T> {
    return this.writeMany([path], operation)
  }

  /** Reserve all paths before waiting, so overlapping batches cannot interleave or deadlock. */
  writeMany<T>(paths: readonly string[], operation: () => Promise<T>): Promise<T> {
    const keys = [...new Set(paths.map(pathKey))]
    const assertWritable = () => {
      const readonly = keys.find(path => this.ports.isReadonly?.(path))
      if (readonly !== undefined) throw new Error(`Resource is read only: ${readonly}`)
    }
    try {
      assertWritable()
    } catch (cause) {
      return Promise.reject(cause)
    }
    const generation = this.generation
    if (!this.isGenerationCurrent(generation))
      return Promise.reject(
        new OperationRetiredError(
          this.closed ? 'disposed' : 'superseded',
          'Workspace operation is stale'
        )
      )
    const previous = keys.flatMap(key => (this.writes.has(key) ? [this.writes.get(key)!] : []))
    const result = this.trackStorageEffect(
      Promise.allSettled(previous).then(async () => {
        this.assertCurrent(generation)
        assertWritable()
        // Retirement revokes queued admission, not an accepted storage effect.
        // Its caller still needs the real completion or failure for recovery.
        return operation()
      }),
      generation,
      'write'
    )
    for (const key of keys) this.writes.set(key, result)
    void result
      .finally(() => {
        for (const key of keys) if (this.writes.get(key) === result) this.writes.delete(key)
      })
      .catch(() => undefined)
    return result
  }

  private trackStorageEffect<T>(
    effect: Promise<T>,
    generation: number,
    kind: 'write' | 'mutation'
  ): Promise<T> {
    this.storageGeneration++
    this.storageEffects.add(effect)
    const finish = () => {
      this.storageEffects.delete(effect)
      // A retired operation cannot alter the saved revision of a later activation.
      if (generation === this.generation) this.storageGeneration++
    }
    void effect.then(finish, error => {
      if (generation === this.generation) {
        for (const [errors, scope] of this.storageWaiters) {
          if (scope === 'storage' || kind === 'write') errors.push(error)
        }
      }
      finish()
    })
    return effect
  }

  /** Track filesystem effects without acquiring another path reservation. */
  private storageEffect<T>(operation: () => Promise<T>): Promise<T> {
    const generation = this.generation
    if (!this.isGenerationCurrent(generation))
      return Promise.reject(
        new OperationRetiredError(
          this.closed ? 'disposed' : 'superseded',
          'Workspace operation is stale'
        )
      )
    return this.trackStorageEffect(
      Promise.resolve().then(() => {
        this.assertCurrent(generation)
        return operation()
      }),
      generation,
      'mutation'
    )
  }

  /**
   * Waits for the writes and saves in `folders` that have started, because they would create a moved
   * or deleted file again. Later saves of its open files wait for the returned function.
   */
  private async holdSaves(...folders: string[]): Promise<() => void> {
    const isInside = (path: string) => folders.some(folder => isPathInside(path, folder))
    // First the writes: one that reads an open file waits for the saves of that file.
    const writes = [...this.writes].filter(([path]) => isInside(path))
    await Promise.allSettled(writes.map(([, write]) => write))
    const resources = this.ports
      .resources()
      .filter(resource => resource.sourcePaths?.some(isInside))
    const releases: (() => void)[] = []
    // The save of an image also saves its documents, so those can only be held afterwards.
    for (const isDocument of [false, true]) {
      const held = resources.flatMap(resource =>
        resource.holdSaves && (resource.kind === 'document') === isDocument
          ? [resource.holdSaves()]
          : []
      )
      releases.push(...(await Promise.all(held)))
    }
    return () => {
      for (const release of releases) release()
    }
  }

  /** Drain admitted physical effects without flushing or saving draft resources. */
  async waitForWrites(): Promise<void> {
    const generation = this.generation
    this.assertCurrent(generation)
    const errors: unknown[] = []
    this.storageWaiters.set(errors, 'storage')
    try {
      do {
        await Promise.allSettled([...this.storageEffects])
        this.assertCurrent(generation)
      } while (this.storageEffects.size)
      if (errors.length) throw new AggregateError(errors, 'Could not finish workspace writes')
    } finally {
      this.storageWaiters.delete(errors)
    }
  }

  /** Wait for a stable resource inventory, including resources acquired by a flush. */
  async flush(): Promise<void> {
    const generation = this.generation
    this.assertCurrent(generation)
    // A path reservation points only to the last queued write. Observe
    // failures throughout the barrier, including writes started by a resource.
    const errors: unknown[] = []
    this.storageWaiters.set(errors, 'flush')
    try {
      while (true) {
        const resources = new Set(this.ports.resources())
        const pending = await Promise.allSettled([
          ...this.writes.values(),
          ...[...resources].map(async resource => {
            if (this.ports.flushResource) await this.ports.flushResource(resource)
            else await resource.flush?.()
          })
        ])
        this.assertCurrent(generation)
        // Follow-up writes can queue more work on an existing resource.
        // Return to the resource pass if the next snapshot is still busy.
        await Promise.allSettled(this.writes.values())
        this.assertCurrent(generation)
        for (const result of pending) {
          if (result.status === 'rejected' && !errors.includes(result.reason))
            errors.push(result.reason)
        }
        if (errors.length) throw new AggregateError(errors, 'Could not flush workspace')
        const current = new Set(this.ports.resources())
        if (
          !this.writes.size &&
          current.size === resources.size &&
          [...current].every(
            resource => resources.has(resource) && !this.ports.hasPendingResourceWork?.(resource)
          )
        )
          return
      }
    } finally {
      this.storageWaiters.delete(errors)
    }
  }

  async replace<Query>(
    paths: string[],
    query: Query,
    replacement: string,
    plan: ReplacementPlanner<Query>,
    onProgress?: (progress: WorkspacePlanProgress) => void
  ): Promise<number> {
    return this.applyPlan(paths, documents => plan(query, replacement, documents), onProgress)
  }

  /**
   * Stage one undoable multi-file edit. `plan` sees each path's current
   * (flushed) source and returns the replacements; any document that changes
   * before staging rejects the whole edit.
   */
  async applyPlan(
    paths: string[],
    plan: (
      documents: WorkspaceSourceDocument[]
    ) => Promise<WorkspaceSourceReplacement[]> | WorkspaceSourceReplacement[],
    onProgress?: (progress: WorkspacePlanProgress) => void
  ): Promise<number> {
    const generation = this.generation
    this.assertCurrent(generation)
    const targets = [...new Set(paths)]
    let completed = 0
    onProgress?.({ phase: 'read', completed: 0, total: targets.length })
    const entries = await mapConcurrent(targets, PLAN_READ_CONCURRENCY, async path => {
      this.assertCurrent(generation)
      let document = this.ports.getDocument(path)
      if (!document) {
        const source = await this.ports.readText(path)
        this.assertCurrent(generation)
        document = this.ports.getDocument(path) ?? this.ports.retainDocument(path, source)
      }
      await document.flush()
      this.assertCurrent(generation)
      const snapshot = {
        document,
        source: document.source.value,
        revision: document.revision.value
      }
      onProgress?.({ phase: 'read', completed: ++completed, total: targets.length, path })
      return [path, snapshot] as const
    })
    this.assertCurrent(generation)
    const snapshots = new Map(entries)
    onProgress?.({ phase: 'plan', completed: 0, total: targets.length })
    const proposed = await plan([...snapshots].map(([path, { source }]) => ({ path, source })))
    this.assertCurrent(generation)
    const seen = new Set<WorkspaceDocument>()
    const edits = proposed.map(edit => {
      const snapshot = snapshots.get(edit.path)
      if (!snapshot || seen.has(snapshot.document) || edit.before !== snapshot.source) {
        throw new Error('Replacement plan does not match the captured workspace')
      }
      seen.add(snapshot.document)
      return { ...edit, revision: snapshot.revision, document: snapshot.document }
    })
    if (edits.length === 0) return 0
    this.stage(edits)
    for (const edit of edits) this.historyScope.add(edit.document)
    this.ports.historyChanged?.()
    await this.publish(edits, onProgress)
    return edits.length
  }

  private stage(edits: Edit[]): void {
    const transaction = edits[0]!.document.createTransaction(this.historyScope)
    const entries = edits.map(edit => {
      const document = this.ports.getDocument(edit.path)
      const next = edit.after
      const expected = edit.before
      const revision = edit.revision
      if (
        !document ||
        document !== edit.document ||
        revision === undefined ||
        document.source.value !== expected ||
        !document.canStageSource(revision)
      ) {
        throw new Error(`Document changed during workspace operation: ${edit.path}`)
      }
      return { document, next, revision }
    })
    // No await between checking every revision and updating every member.
    for (const { document, next, revision } of entries) {
      if (!document.stageSource(next, revision, transaction))
        throw new Error('Workspace staging invariant failed')
    }
  }

  private async publish(
    edits: Edit[],
    onProgress?: (progress: WorkspacePlanProgress) => void
  ): Promise<void> {
    let completed = 0
    onProgress?.({ phase: 'publish', completed, total: edits.length })
    const results = await Promise.allSettled(
      edits.map(edit =>
        Promise.resolve().then(async () => {
          await edit.document.publishSource()
          onProgress?.({
            phase: 'publish',
            completed: ++completed,
            total: edits.length,
            path: edit.path
          })
        })
      )
    )
    const errors = results
      .filter(result => result.status === 'rejected')
      .map(result => result.reason)
    if (errors.length === 1) throw errors[0]
    if (errors.length) throw new AggregateError(errors, 'Could not publish workspace edits')
  }

  get canUndo(): boolean {
    return !this.closed && this.history.canUndo
  }
  get canRedo(): boolean {
    return !this.closed && this.history.canRedo
  }

  ownsHistory(direction: 'undo' | 'redo', path?: string | null): boolean {
    const transaction = this.history.peek(direction)
    const document = path ? this.ports.getDocument(path) : undefined
    return (
      !this.closed &&
      !!transaction?.owner.canMove(transaction, direction) &&
      (!path || (!!document && transaction.members.has(document)))
    )
  }

  async undo(): Promise<void> {
    await this.move('undo')
  }
  async redo(): Promise<void> {
    await this.move('redo')
  }

  /**
   * Flush editor/resource state, then persist every dirty resource through the
   * host. Partial save failures are aggregated by the host persist callback.
   */
  async saveAll(ops: {
    /** Push UI edits into resources before the flush barrier. */
    prepare?: () => Promise<void>
    persist: () => Promise<void>
  }): Promise<void> {
    const generation = this.generation
    this.assertCurrent(generation)
    await ops.prepare?.()
    this.assertCurrent(generation)
    await this.flush()
    this.assertCurrent(generation)
    await ops.persist()
    this.assertCurrent(generation)
  }

  /**
   * Revert dirty resources under the current activation. Host owns which
   * resources revert and how overlays are cleared.
   */
  async discardDirty(ops: { revert: () => Promise<void> }): Promise<void> {
    const generation = this.generation
    this.assertCurrent(generation)
    await this.flush()
    this.assertCurrent(generation)
    await ops.revert()
    this.assertCurrent(generation)
  }

  /**
   * Publish a workspace rescan under the current activation. Used after
   * external worktree changes or bulk filesystem copies.
   */
  async rescan(
    path: string,
    ops: {
      publishMutation: (path: string) => Promise<void>
    }
  ): Promise<void> {
    const generation = this.generation
    return this.storageEffect(async () => {
      this.sources.invalidate(path)
      await ops.publishMutation(path)
      this.assertCurrent(generation)
    })
  }

  /**
   * Run a filesystem rename under the current activation, then remap open
   * resources. Disk failure leaves workspace state unchanged; remap runs only
   * after the filesystem and session mutation succeed. When disk succeeds and
   * mutation fails, the filesystem change stands and the error surfaces so the
   * host can recover without silently rebinding open resources.
   */
  async renamePath(
    from: string,
    to: string,
    ops: {
      /** Where the files that studios keep for the moved ones are and will be. */
      studioPaths?: readonly string[]
      renameOnDisk: () => Promise<void>
      publishMutation: () => Promise<void>
      remap: (from: string, to: string) => void
    }
  ): Promise<void> {
    const generation = this.generation
    return this.storageEffect(async () => {
      const reservations: Array<() => void> = []
      const failures: unknown[] = []
      try {
        // Storage-owning resources decide whether their backing files can move.
        // Admission must happen before the filesystem changes; flush is not consent
        // to persist or discard a retained editor's unsaved state.
        for (const resource of this.ports.resources()) {
          const release = resource.prepareRename?.(from, to)
          if (release) reservations.push(release)
        }
        reservations.push(await this.holdSaves(from, to, ...(ops.studioPaths ?? [])))
        this.assertCurrent(generation)
        await ops.renameOnDisk()
        this.assertCurrent(generation)
        this.sources.invalidate(from)
        this.sources.invalidate(to)
        try {
          await ops.publishMutation()
          this.assertCurrent(generation)
        } catch (error) {
          const detail = error instanceof Error ? error.message : String(error)
          throw new Error(
            `Filesystem rename succeeded (${from} → ${to}) but workspace update failed: ${detail}`,
            { cause: error }
          )
        }
        ops.remap(from, to)
        this.sources.remap(from, to)
      } catch (cause) {
        failures.push(cause)
      }
      for (const release of reservations.reverse()) {
        try {
          release()
        } catch (cause) {
          failures.push(cause)
        }
      }
      if (failures.length === 1) throw failures[0]
      if (failures.length) throw new AggregateError(failures, 'Could not finish workspace rename')
    })
  }

  /**
   * Run a filesystem delete under the current activation. Open resources are
   * closed only after disk removal and session mutation succeed. When disk
   * succeeds and mutation fails, open resources stay bound and the error
   * surfaces rather than silently closing them.
   */
  async deletePath(
    path: string,
    ops: {
      removeOnDisk: () => Promise<void>
      publishMutation: () => Promise<void>
      closeOpen: (path: string) => void
    }
  ): Promise<void> {
    const generation = this.generation
    return this.storageEffect(async () => {
      const releaseSaves = await this.holdSaves(path)
      try {
        this.assertCurrent(generation)
        await ops.removeOnDisk()
        this.assertCurrent(generation)
        this.sources.invalidate(path)
        try {
          await ops.publishMutation()
          this.assertCurrent(generation)
        } catch (error) {
          const detail = error instanceof Error ? error.message : String(error)
          throw new Error(
            `Filesystem delete succeeded (${path}) but workspace update failed: ${detail}`,
            { cause: error }
          )
        }
        this.sources.removePath(path)
        ops.closeOpen(path)
      } finally {
        releaseSaves()
      }
    })
  }

  private async move(direction: 'undo' | 'redo'): Promise<void> {
    const generation = this.generation
    this.assertCurrent(generation)
    await Promise.all(this.historyDocuments().map(document => document.flush()))
    this.assertCurrent(generation)
    const transaction = this.history.peek(direction)
    if (!transaction) return
    if (
      !(await transaction.owner.move(transaction, direction, () =>
        this.isGenerationCurrent(generation)
      ))
    ) {
      throw new Error('Document changed during workspace operation')
    }
    this.ports.historyChanged?.()
  }
}
