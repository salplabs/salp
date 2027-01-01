import {
  createMemo,
  createSignal,
  onCleanup,
  runWithOwner,
  until,
  type Accessor
} from '@solidjs/signals'
import { createLifetime } from '~/runtime/owner'
import { documentPathSuffix } from '~/workbench/editor/documentIdentity'
import { isReadonlyResourcePath } from '~/workbench/resources/resourceAccess'
import { MAX_WORLD_EDITS_PER_REQUEST } from '@salplabs/protocol'
import type {
  WorldBlockEditInput,
  WorldBlockReadResult,
  WorldChunkOutcome,
  WorldChunkSummary,
  WorldDimensionDescriptor,
  WorldDimension,
  WorldEditSummary,
  WorldMetadata,
  WorldPreviewSession,
  WorldRegionOutcome,
  WorldRegionLoadOptions
} from '@salplabs/ide-runtime/protocol'
import { openWorldSession } from '@salplabs/ide-runtime/browser/world'
import type { EditorResourceBase } from '~/workbench/resources/editorResources'
import { updateWorldChunkCache, type WorldLoadedChunk } from './model'
import {
  WorldDraftJournal,
  parseWorldDraft,
  readWorldDraftCells,
  sameWorldDraftCell,
  worldDraftCellKey,
  type WorldDraftCell
} from './worldDraft'
import {
  abortWorldPreviewOpen,
  beginWorldPreviewClose,
  beginWorldPreviewOpen,
  finishWorldPreviewClose,
  finishWorldPreviewOpen,
  initialWorldPreviewSession,
  worldPreviewAcceptsWork,
  worldPreviewIsLoading
} from './worldPreviewSession'

/** Opaque load-admission token; generation numbers stay inside the resource. */
export type WorldLoadEpoch = { readonly __brand: 'WorldLoadEpoch' }

const epochGenerations = new WeakMap<WorldLoadEpoch, { owner: object; generation: number }>()

function createLoadEpoch(owner: object, generation: number): WorldLoadEpoch {
  const epoch: WorldLoadEpoch = { __brand: 'WorldLoadEpoch' }
  epochGenerations.set(epoch, { owner, generation })
  return epoch
}

function generationOf(owner: object, epoch: WorldLoadEpoch): number {
  const admitted = epochGenerations.get(epoch)
  if (admitted?.owner !== owner) throw new Error('Unknown world load epoch')
  return admitted.generation
}

/** Numeric two-level index avoids allocating/parsing `"x,z"` keys while flying. */
class WorldRegionOccupancyIndex {
  private readonly rows = new Map<number, Map<number, number>>()

  get(x: number, z: number): number | undefined {
    return this.rows.get(z)?.get(x)
  }

  set(x: number, z: number, mask: number): void {
    let row = this.rows.get(z)
    if (!row) {
      row = new Map()
      this.rows.set(z, row)
    }
    row.set(x, mask)
  }

  delete(x: number, z: number): void {
    const row = this.rows.get(z)
    if (!row) return
    row.delete(x)
    if (row.size === 0) this.rows.delete(z)
  }

  clear(): void {
    this.rows.clear()
  }
}

type WorldPreviewState = {
  sessionName: string
  worldPath: string
  projectPath: string
  chunks: Map<string, WorldLoadedChunk>
  descriptor: WorldDimensionDescriptor
  metadata: WorldMetadata | null
  /** What is damaged in the database. Such a world can only be looked at. */
  damage?: string
  occupancy: WorldRegionOccupancyIndex
}

/**
 * Session-owned resource for one configured-world preview tab.
 *
 * The LevelDB session is retained for as long as any pane references this
 * resource, so switching tabs or regrouping never re-opens the database.
 * Chunk data streams through `load` calls; the resource value only mirrors
 * what has been fetched so far. World edits remain in the session overlay
 * until the standard workbench Save action commits them.
 */
export type WorldPreviewResource = EditorResourceBase<WorldPreviewState> & {
  readonly kind: 'retained'
  readonly restoredGeneration?: Accessor<number>
  takeRecoveredEdits?: (dimension: WorldDimension) => WorldDraftCell[]
  /** Deep lifecycle — phase + load generation stay inside the resource. */
  open: () => Promise<void>
  close: () => Promise<void>
  /** Admit a new load epoch and cancel superseded host loads. */
  admitLoads: () => WorldLoadEpoch
  listChunks: (dimension?: WorldDimension) => Promise<WorldChunkSummary[]>
  loadChunks: (
    chunks: Array<[number, number]>,
    dimension?: WorldDimension,
    epoch?: WorldLoadEpoch
  ) => Promise<WorldChunkOutcome[]>
  loadRegions: (
    regions: Array<[number, number]>,
    dimension?: WorldDimension,
    epoch?: WorldLoadEpoch,
    options?: WorldRegionLoadOptions
  ) => Promise<WorldRegionOutcome[]>
  applyEdits: (
    edits: WorldBlockEditInput[],
    dimension?: WorldDimension
  ) => Promise<WorldEditSummary>
  reloadSummaries: (dimension?: WorldDimension) => Promise<void>
  /** Every block in an inclusive box, including blocks hidden inside terrain. */
  readBlocks: (
    min: [number, number, number],
    max: [number, number, number],
    dimension?: WorldDimension
  ) => Promise<WorldBlockReadResult>
  loadRegionOccupancy: (
    centerX: number,
    centerZ: number,
    radius: number,
    dimension?: WorldDimension
  ) => Promise<void>
  markClean: () => void
  flush: () => Promise<void>
  save: () => Promise<boolean>
  revert: () => Promise<boolean>
}

export function createWorldPreviewResource(
  identity: string,
  projectPath: string,
  worldPath: string,
  options: {
    webRoot?: () => Promise<FileSystemDirectoryHandle | null> | FileSystemDirectoryHandle | null
    webWorldRoots?: () => Promise<readonly string[]> | readonly string[]
  } = {}
): WorldPreviewResource {
  let session: WorldPreviewSession | null = null
  let sessionPromise: Promise<WorldPreviewSession> | null = null
  let closePromise: Promise<void> | null = null
  const sessionState = initialWorldPreviewSession()
  let lateCloseFailure: { cause: unknown } | null = null
  const activeMutations = new Set<Promise<unknown>>()
  let pendingRevert: Promise<void> | null = null
  let editEpoch = 0
  let summaryRequest = 0
  let viewedDimension: WorldDimension | undefined
  let occupancyPageKey = ''
  const draftJournal = new WorldDraftJournal()
  const recoveredEdits = new Map<WorldDimension, WorldDraftCell[]>()
  let editAdmission: Promise<void> = Promise.resolve()

  function closedError(): DOMException {
    return new DOMException('World preview resource closed', 'AbortError')
  }

  function isClosed(): boolean {
    return !worldPreviewAcceptsWork(sessionState) || sessionState.loads.disposed
  }

  async function releaseSession(
    opened: WorldPreviewSession,
    drainMutations = false
  ): Promise<void> {
    const failures: unknown[] = []
    try {
      opened.cancelLoadsBefore(sessionState.loads.generation)
    } catch (cause) {
      failures.push(cause)
    }
    // Accepted writes must settle before the database is released, even when
    // cancellation fails. Their callers retain responsibility for edit errors.
    if (drainMutations) await Promise.allSettled([...activeMutations])
    try {
      await opened.close()
    } catch (cause) {
      failures.push(cause)
    }
    if (failures.length === 1) throw failures[0]
    if (failures.length) throw new AggregateError(failures, 'Could not release world session')
  }

  function trackMutation<T>(run: () => Promise<T>): Promise<T> {
    if (isClosed()) return Promise.reject(closedError())
    const operation = run()
    activeMutations.add(operation)
    void operation.finally(() => activeMutations.delete(operation)).catch(() => {})
    return operation
  }

  function trackMutationAfterRevert<T>(run: () => Promise<T>): Promise<T> {
    // Capture admission order. A later Revert may itself be waiting for this
    // mutation, so waiting on the latest barrier would create a cycle.
    const precedingRevert = pendingRevert
    return trackMutation(async () => {
      if (precedingRevert) {
        await precedingRevert
        if (isClosed()) throw closedError()
      }
      return run()
    })
  }

  async function flush(): Promise<void> {
    const failures: unknown[] = []
    while (activeMutations.size > 0) {
      const settled = await Promise.allSettled([...activeMutations])
      for (const result of settled) {
        if (result.status === 'rejected') failures.push(result.reason)
      }
    }
    if (failures.length === 1) throw failures[0]
    if (failures.length) throw new AggregateError(failures, 'Could not flush world edits')
  }

  const initialValue: WorldPreviewState = {
    sessionName: '',
    worldPath,
    projectPath,
    chunks: new Map(),
    descriptor: {
      columnCount: 0,
      minX: null,
      maxX: null,
      minZ: null,
      maxZ: null,
      anchorX: null,
      anchorZ: null
    },
    metadata: null,
    occupancy: new WorldRegionOccupancyIndex()
  }
  const lifetime = createLifetime()
  const resourceDraft = {
    value: initialValue,
    revision: 0,
    error: null as string | null,
    summaryError: null as string | null,
    dirty: false,
    restoredGeneration: 0
  }
  const snapshot = () => ({
    ...resourceDraft,
    value: { ...resourceDraft.value },
    loading: worldPreviewIsLoading(sessionState.phase)
  })
  const [read, setPublication] = lifetime.run(() => createSignal(snapshot()))
  const publish = () => {
    if (lifetime.active) runWithOwner(null, () => setPublication(snapshot()))
  }
  // Status and summary publications must not re-admit the world's restoration
  // generation. In particular, the metadata async memo reloads summaries.
  const fields = lifetime.run(() => ({
    restoredGeneration: createMemo(() => read().restoredGeneration),
    revision: createMemo(() => read().revision),
    loading: createMemo(() => read().loading),
    error: createMemo(() => read().error ?? read().summaryError),
    dirty: createMemo(() => read().dirty)
  }))

  function publishChunks(outcomes: WorldChunkOutcome[]) {
    const current = resourceDraft.value
    updateWorldChunkCache(current.chunks, outcomes)
    for (const outcome of outcomes) {
      if (!outcome.preview) continue
      const regionX = Math.floor(outcome.x / 4)
      const regionZ = Math.floor(outcome.z / 4)
      const localX = ((outcome.x % 4) + 4) % 4
      const localZ = ((outcome.z % 4) + 4) % 4
      current.occupancy.set(
        regionX,
        regionZ,
        (current.occupancy.get(regionX, regionZ) ?? 0) | (1 << (localZ * 4 + localX))
      )
    }
    {
      resourceDraft.value = { ...current }
      publish()
    }
    {
      resourceDraft.revision++
      publish()
    }
  }

  const [question, setQuestion] = lifetime.run(() => createSignal<object | null>(null))
  let openingTransport: Promise<WorldPreviewSession> | null = null
  const opening = lifetime.run(() =>
    createMemo(() => {
      if (!question()) return null
      let retired = false
      onCleanup(() => {
        retired = true
      })
      openingTransport = (async () => {
        const webRoot = options.webRoot ? await options.webRoot() : null
        if (isClosed() || retired) throw closedError()
        const webWorldRoots = options.webWorldRoots ? await options.webWorldRoots() : null
        if (isClosed() || retired) throw closedError()
        const opened = await openWorldSession(projectPath, worldPath, { webRoot, webWorldRoots })
        if (isClosed() || retired) {
          try {
            await releaseSession(opened)
          } catch (cause) {
            lateCloseFailure = { cause }
            throw cause
          }
          throw closedError()
        }
        return opened
      })()
      return openingTransport
    })
  )
  async function ensureSession(): Promise<WorldPreviewSession> {
    if (isClosed()) throw closedError()
    if (session && sessionState.phase === 'open') return session
    if (!sessionPromise) {
      sessionState.phase = beginWorldPreviewOpen(sessionState.phase)
      {
        resourceDraft.error = null
        publish()
      }
      publish()
      runWithOwner(null, () => setQuestion({}))
      sessionPromise = until(() => opening())
        .then(opened => {
          if (!opened || isClosed()) {
            sessionState.phase = abortWorldPreviewOpen(sessionState.phase)
            publish()
            throw closedError()
          }
          session = opened
          sessionState.phase = finishWorldPreviewOpen(sessionState.phase)
          {
            resourceDraft.value = {
              ...resourceDraft.value,
              sessionName: opened.name,
              metadata: opened.metadata,
              damage: opened.damage
            }
            publish()
          }
          publish()
          return opened
        })
        .catch(cause => {
          if (sessionState.phase === 'opening')
            sessionState.phase = abortWorldPreviewOpen(sessionState.phase)
          if (!isClosed()) {
            {
              resourceDraft.error = cause instanceof Error ? cause.message : String(cause)
              publish()
            }
            publish()
          } else publish()
          sessionPromise = null
          throw cause
        })
        .finally(() => {
          publish()
        })
    }
    return sessionPromise
  }

  /** Deep open — owns session phase; callers do not hold load tokens. */
  async function open(): Promise<void> {
    await ensureSession()
  }

  /** Admit a new load epoch; cancels host work from prior epochs. */
  function admitLoads(): WorldLoadEpoch {
    const generation = sessionState.loads.bump()
    session?.cancelLoadsBefore(generation)
    return createLoadEpoch(sessionState, generation)
  }

  function resolveLoadGeneration(epoch?: WorldLoadEpoch): number {
    return epoch ? generationOf(sessionState, epoch) : sessionState.loads.generation
  }

  function close(): Promise<void> {
    if (closePromise) return closePromise
    sessionState.phase = beginWorldPreviewClose(sessionState.phase)
    sessionState.loads.dispose()
    const pending = sessionPromise
    const opened = session
    session = null
    closePromise = (async () => {
      try {
        if (opened) await releaseSession(opened, true)
        else {
          await Promise.allSettled([...activeMutations])
          if (pending)
            await Promise.allSettled([pending, ...(openingTransport ? [openingTransport] : [])])
          if (lateCloseFailure) throw lateCloseFailure.cause
        }
      } finally {
        sessionPromise = null
        sessionState.phase = finishWorldPreviewClose(sessionState.phase)
        resourceDraft.value.chunks.clear()
        resourceDraft.value.occupancy.clear()
        occupancyPageKey = ''
        lifetime.dispose()
      }
    })()
    return closePromise
  }

  function performEdits(
    edits: WorldBlockEditInput[],
    dimension?: WorldDimension
  ): Promise<WorldEditSummary> {
    if (isReadonlyResourcePath(worldPath))
      return Promise.reject(new Error('This world is read only'))
    if (edits.length === 0) return Promise.resolve({ subChunksTouched: 0, voxelsChanged: 0 })
    const previousAdmission = editAdmission
    let releaseAdmission!: () => void
    editAdmission = new Promise(resolve => {
      releaseAdmission = resolve
    })
    return (async () => {
      // A save may already be in flight. Treat even a pending edit as newer
      // than that save until the host reports whether it changed anything.
      editEpoch++
      let opened: WorldPreviewSession
      let writing: Promise<WorldEditSummary>
      await previousAdmission
      try {
        opened = await ensureSession()
        if (opened.damage) throw new Error('This world is damaged and read only')
        await draftJournal.rememberBefore(opened, edits, dimension ?? 'overworld')
        if (isReadonlyResourcePath(worldPath)) throw new Error('This world is read only')
        writing = opened.applyEdits(edits, dimension)
      } finally {
        releaseAdmission()
      }
      const summary = await writing
      if (isClosed()) throw closedError()
      if (summary.voxelsChanged > 0) {
        draftJournal.markChanged(edits, dimension ?? 'overworld')
        editEpoch++
        {
          resourceDraft.dirty = true
          publish()
        }
        {
          resourceDraft.revision++
          publish()
        }
      }
      occupancyPageKey = ''
      // Later batches of an old edit can finish after the view switched dimensions.
      if (viewedDimension && viewedDimension !== (dimension ?? 'overworld')) return summary
      const request = ++summaryRequest
      // The session has staged this batch even if its updated summary is unavailable.
      try {
        const descriptor = await opened.describeDimension(dimension)
        if (isClosed()) throw closedError()
        if (request !== summaryRequest) return summary
        resourceDraft.value.descriptor = descriptor
        resourceDraft.summaryError = null
      } catch (cause) {
        if (isClosed()) throw closedError()
        if (request !== summaryRequest) return summary
        resourceDraft.summaryError = cause instanceof Error ? cause.message : String(cause)
      }
      {
        resourceDraft.value = { ...resourceDraft.value }
        publish()
      }
      return summary
    })().finally(releaseAdmission)
  }

  const resource: WorldPreviewResource = {
    kind: 'retained',
    identity,
    sourcePaths: [worldPath],
    prepareRename: (from, to) => {
      if (isClosed()) return
      const touchesWorld = (path: string) =>
        documentPathSuffix(path, worldPath) !== null || documentPathSuffix(worldPath, path) !== null
      if (touchesWorld(from) || touchesWorld(to)) {
        throw new Error('Close the World editor before renaming its world directory or files.')
      }
      return undefined
    },
    restoredGeneration: fields.restoredGeneration,
    takeRecoveredEdits: dimension => {
      const cells = recoveredEdits.get(dimension) ?? []
      recoveredEdits.delete(dimension)
      return cells
    },
    value: {
      get value() {
        return read().value
      }
    },
    revision: {
      get value() {
        return fields.revision()
      }
    },
    loading: {
      get value() {
        return fields.loading()
      }
    },
    error: {
      get value() {
        return fields.error()
      }
    },
    dirty: {
      get value() {
        return fields.dirty()
      }
    },
    open,
    close,
    admitLoads,
    listChunks: async dimension => {
      const opened = await ensureSession()
      const chunks = await opened.listChunks(dimension)
      if (isClosed()) throw closedError()
      return chunks
    },
    loadChunks: async (chunks, dimension, epoch) => {
      if (chunks.length === 0) return []
      const requestGeneration = resolveLoadGeneration(epoch)
      const opened = await ensureSession()
      const outcomes = await opened.loadChunks(chunks, dimension, requestGeneration)
      if (sessionState.loads.disposed || requestGeneration < sessionState.loads.generation) {
        throw new DOMException('Obsolete world preview generation', 'AbortError')
      }
      publishChunks(outcomes)
      return outcomes
    },
    loadRegions: async (regions, dimension, epoch, options) => {
      if (regions.length === 0 && !options?.sections?.length) return []
      const requestGeneration = resolveLoadGeneration(epoch)
      const outcomes = await (
        await ensureSession()
      ).loadRegions(regions, dimension, requestGeneration, options)
      if (sessionState.loads.disposed || requestGeneration < sessionState.loads.generation) {
        throw new DOMException('Obsolete world preview generation', 'AbortError')
      }
      return outcomes
    },
    applyEdits: (edits, dimension) =>
      trackMutationAfterRevert(() => performEdits(edits, dimension)),
    readBlocks: async (min, max, dimension) => {
      // Reads observe the staged overlay, so they wait for earlier edits.
      await Promise.allSettled([...activeMutations])
      const result = await (await ensureSession()).readBlocks(min, max, dimension)
      if (isClosed()) throw closedError()
      return result
    },
    reloadSummaries: async dimension => {
      viewedDimension = dimension ?? 'overworld'
      const request = ++summaryRequest
      try {
        const descriptor = await (await ensureSession()).describeDimension(dimension)
        if (isClosed()) throw closedError()
        if (request !== summaryRequest) return
        resourceDraft.summaryError = null
        resourceDraft.value.occupancy.clear()
        occupancyPageKey = ''
        {
          resourceDraft.value = {
            ...resourceDraft.value,
            descriptor
          }
          publish()
        }
        {
          resourceDraft.revision++
          publish()
        }
      } catch (cause) {
        if (!isClosed() && request === summaryRequest) {
          resourceDraft.summaryError = cause instanceof Error ? cause.message : String(cause)
          publish()
        }
        throw cause
      }
    },
    loadRegionOccupancy: async (centerX, centerZ, radius, dimension) => {
      const requestKey = `${dimension ?? 'overworld'}:${centerX},${centerZ}:${radius}`
      if (requestKey === occupancyPageKey) return
      const opened = await ensureSession()
      const entries = await opened.listRegionOccupancy(centerX, centerZ, radius, dimension)
      if (isClosed()) throw closedError()
      const occupancy = resourceDraft.value.occupancy
      for (let regionZ = centerZ - radius; regionZ <= centerZ + radius; regionZ++) {
        for (let regionX = centerX - radius; regionX <= centerX + radius; regionX++) {
          occupancy.delete(regionX, regionZ)
        }
      }
      for (const entry of entries) {
        occupancy.set(entry.regionX, entry.regionZ, entry.columnMask)
      }
      {
        resourceDraft.value = { ...resourceDraft.value }
        publish()
      }
      occupancyPageKey = requestKey
      {
        resourceDraft.revision++
        publish()
      }
    },
    markClean: () => {
      {
        resourceDraft.dirty = false
        publish()
      }
      draftJournal.clear()
    },
    flush,
    hasPendingWork: () => activeMutations.size > 0,
    save: () =>
      trackMutationAfterRevert(async () => {
        if (isReadonlyResourcePath(worldPath)) return false
        if (!resourceDraft.dirty) return false
        const savedEpoch = editEpoch
        {
          resourceDraft.error = null
          publish()
        }
        try {
          const opened = await ensureSession()
          if (isReadonlyResourcePath(worldPath)) return false
          await opened.save()
          if (editEpoch === savedEpoch) {
            {
              resourceDraft.dirty = false
              publish()
            }
            draftJournal.clear()
          }
          return true
        } catch (cause) {
          {
            resourceDraft.error = cause instanceof Error ? cause.message : String(cause)
            publish()
          }
          throw cause
        }
      }),
    revert: () => {
      if (isClosed()) return Promise.reject(closedError())
      const earlierMutations = [...activeMutations]
      let release!: () => void
      const barrier = new Promise<void>(resolve => {
        release = resolve
      })
      pendingRevert = barrier
      return trackMutation(async () => {
        try {
          // Settle prior edits before discarding their overlay. New edits and
          // saves wait for this Revert instead of racing its acknowledgement.
          await Promise.allSettled(earlierMutations)
          if (isClosed()) throw closedError()
          if (!resourceDraft.dirty) return false
          {
            resourceDraft.error = null
            publish()
          }
          const opened = await ensureSession()
          await opened.revert()
          resourceDraft.value.chunks.clear()
          resourceDraft.value.occupancy.clear()
          occupancyPageKey = ''
          {
            resourceDraft.value = {
              ...resourceDraft.value,
              descriptor: {
                columnCount: 0,
                minX: null,
                maxX: null,
                minZ: null,
                maxZ: null,
                anchorX: null,
                anchorZ: null
              }
            }
            publish()
          }
          {
            resourceDraft.dirty = false
            publish()
          }
          draftJournal.clear()
          recoveredEdits.clear()
          {
            resourceDraft.revision++
            publish()
          }
          return true
        } catch (cause) {
          {
            resourceDraft.error = cause instanceof Error ? cause.message : String(cause)
            publish()
          }
          throw cause
        } finally {
          release()
          if (pendingRevert === barrier) pendingRevert = null
        }
      })
    },
    captureSessionDraft: async () => {
      for (let attempt = 0; attempt < 3; attempt++) {
        await flush()
        if (!resourceDraft.dirty) return null
        const epoch = editEpoch
        const draft = await draftJournal.capture(await ensureSession(), worldPath)
        if (epoch === editEpoch)
          return { type: 'salp-world-cells-v1', editorKind: 'world', value: draft }
      }
      throw new Error('World edits are still changing. The next recovery checkpoint will retry.')
    },
    restoreSessionDraft: input => {
      const draft = parseWorldDraft(input, worldPath)
      if (!draft || resourceDraft.dirty || activeMutations.size || isClosed())
        return Promise.resolve(false)
      // Recovery owns the clean overlay until replay or rollback settles. Later
      // edits, Save and Revert must not enter a rollback that could erase them.
      let release!: () => void
      const barrier = new Promise<void>(resolve => {
        release = resolve
      })
      pendingRevert = barrier
      return trackMutation(async () => {
        const epoch = editEpoch
        const opened = await ensureSession()
        const groups = new Map<WorldDimension, WorldDraftCell[]>()
        for (const cell of draft.cells) {
          const cells = groups.get(cell.dimension) ?? []
          cells.push(cell)
          groups.set(cell.dimension, cells)
        }
        const replay = new Map<WorldDimension, WorldDraftCell[]>()
        // Check the entire draft before staging any cell. Already-recovered
        // values are accepted so replay remains safe after interrupted saves.
        for (const [dimension, cells] of groups) {
          const current = await readWorldDraftCells(
            opened,
            cells.map(cell => cell.before),
            dimension
          )
          const changed: WorldDraftCell[] = []
          for (const cell of cells) {
            const existing = current.get(worldDraftCellKey(cell.before, dimension))!
            if (sameWorldDraftCell(existing, cell.after)) continue
            if (!sameWorldDraftCell(existing, cell.before)) return false
            changed.push(cell)
          }
          replay.set(dimension, changed)
        }
        if (epoch !== editEpoch || resourceDraft.dirty || isClosed()) return false
        try {
          for (const [dimension, cells] of replay) {
            for (let offset = 0; offset < cells.length; offset += MAX_WORLD_EDITS_PER_REQUEST) {
              await performEdits(
                cells.slice(offset, offset + MAX_WORLD_EDITS_PER_REQUEST).map(cell => cell.after),
                dimension
              )
            }
            if (cells.length) recoveredEdits.set(dimension, cells)
          }
          resourceDraft.value.chunks.clear()
          resourceDraft.value.occupancy.clear()
          occupancyPageKey = ''
          {
            resourceDraft.restoredGeneration++
            publish()
          }
          {
            resourceDraft.revision++
            publish()
          }
          return true
        } catch (cause) {
          // Recovery owns a previously clean overlay. Roll back replay without
          // publishing any world files, and retain the durable draft for retry.
          try {
            await opened.revert()
            {
              resourceDraft.dirty = false
              publish()
            }
            draftJournal.clear()
            recoveredEdits.clear()
            {
              resourceDraft.restoredGeneration++
              publish()
            }
          } catch (rollback) {
            throw new AggregateError([cause, rollback], 'World recovery and rollback both failed', {
              cause: rollback
            })
          }
          throw cause
        }
      }).finally(() => {
        release()
        if (pendingRevert === barrier) pendingRevert = null
      })
    },
    dispose: () => {
      void close()
    }
  }
  return resource
}
