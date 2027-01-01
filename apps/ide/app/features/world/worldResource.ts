import { createWorldMutations, closedError } from './worldMutations'
import { createMemo, createSignal, runWithOwner, type Accessor } from '@solidjs/signals'
import { createGenerationGate } from '@salplabs/task-queue'
import { createLifetime } from '~/shared/owner'
import { heldWhileHidden } from '@salplabs/ui/view-shown'
import { documentPathSuffix } from '~/workbench/editor/documentIdentity'
import { isReadonlyResourcePath } from '~/workbench/resources/resourceAccess'
import { MAX_WORLD_EDITS_PER_REQUEST } from '@salplabs/protocol'
import type {
  WorldBlockEditInput,
  WorldBlockReadResult,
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
import { resourcePort } from '~/workbench/resources/resourcePort'
import { WORLD_DRAFT } from './worldContracts'
import {
  WorldDraftJournal,
  parseWorldDraft,
  planWorldRecovery,
  type WorldDraftCell
} from './worldDraft'

export type WorldLoadEpoch = { readonly owner: symbol; readonly generation: number }

/** Numeric two-level index avoids allocating/parsing `"x,z"` keys while flying. */
class WorldRegionOccupancyIndex {
  private readonly rows = new Map<number, Map<number, number>>()

  page?: { key: string; centerX: number; centerZ: number; radius: number }

  get(x: number, z: number): number | undefined {
    const mask = this.rows.get(z)?.get(x)
    if (mask !== undefined) return mask
    // The service omits empty regions. Only a completed page confirms empty space.
    const page = this.page
    return page &&
      Math.abs(x - page.centerX) <= page.radius &&
      Math.abs(z - page.centerZ) <= page.radius
      ? 0
      : undefined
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
    this.page = undefined
    this.rows.clear()
  }
}

type WorldPreviewState = {
  sessionName: string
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
 * Save commits edits from the session overlay.
 */
export type WorldPreviewResource = EditorResourceBase<WorldPreviewState> & {
  readonly kind: 'retained'
  readonly restoredGeneration?: Accessor<number>
  takeRecoveredEdits?: (dimension: WorldDimension) => WorldDraftCell[]
  open: () => Promise<void>
  close: () => Promise<void>
  /** Admit a new load epoch and cancel superseded host loads. */
  admitLoads: () => WorldLoadEpoch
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
  flush: () => Promise<void>
  save: () => Promise<boolean>
  revert: () => Promise<boolean>
}

export function createWorldPreviewResource(
  identity: string,
  projectPath: string,
  worldPath: string,
  options: {
    isReadonly?: (path: string) => boolean
    webRoot?: () => Promise<FileSystemDirectoryHandle | null> | FileSystemDirectoryHandle | null
    webWorldRoots?: () => Promise<readonly string[]> | readonly string[]
  } = {}
): WorldPreviewResource {
  const isReadonly = options.isReadonly ?? isReadonlyResourcePath
  let session: WorldPreviewSession | null = null
  let opening: Promise<WorldPreviewSession> | null = null
  let closePromise: Promise<void> | null = null
  const loads = createGenerationGate()
  const owner = Symbol('world')
  let lateCloseFailure: { cause: unknown } | null = null
  let editEpoch = 0
  let summaryRequest = 0
  let viewedDimension: WorldDimension | undefined
  const draftJournal = new WorldDraftJournal()
  const recoveredEdits = new Map<WorldDimension, WorldDraftCell[]>()
  let editAdmission: Promise<void> = Promise.resolve()

  function isClosed(): boolean {
    return loads.disposed
  }

  const { mutate, replaceOverlay, flush, settlePending, hasPendingWork } =
    createWorldMutations(isClosed)

  async function releaseSession(
    opened: WorldPreviewSession,
    drainMutations = false
  ): Promise<void> {
    const failures: unknown[] = []
    try {
      opened.cancelLoadsBefore(loads.generation)
    } catch (cause) {
      failures.push(cause)
    }
    // Accepted writes must settle before the database is released, even when
    // cancellation fails. Their callers retain responsibility for edit errors.
    if (drainMutations) await settlePending()
    try {
      await opened.close()
    } catch (cause) {
      failures.push(cause)
    }
    if (failures.length === 1) throw failures[0]
    if (failures.length) throw new AggregateError(failures, 'Could not release world session')
  }

  const emptyDescriptor = (): WorldDimensionDescriptor => ({
    columnCount: 0,
    minX: null,
    maxX: null,
    minZ: null,
    maxZ: null,
    anchorX: null,
    anchorZ: null
  })
  const initialValue: WorldPreviewState = {
    sessionName: '',
    descriptor: emptyDescriptor(),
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
    loading: opening !== null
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

  async function openSession(): Promise<WorldPreviewSession> {
    if (isClosed()) throw closedError()
    const webRoot = options.webRoot ? await options.webRoot() : null
    if (isClosed()) throw closedError()
    const webWorldRoots = options.webWorldRoots ? await options.webWorldRoots() : null
    if (isClosed()) throw closedError()
    const opened = await openWorldSession(projectPath, worldPath, { webRoot, webWorldRoots })
    if (isClosed()) {
      try {
        await releaseSession(opened)
      } catch (cause) {
        lateCloseFailure = { cause }
        throw cause
      }
      throw closedError()
    }
    session = opened
    resourceDraft.value.sessionName = opened.name
    resourceDraft.value.metadata = opened.metadata
    resourceDraft.value.damage = opened.damage
    return opened
  }

  async function ensureSession(): Promise<WorldPreviewSession> {
    if (isClosed()) throw closedError()
    if (session) return session
    if (!opening) {
      resourceDraft.error = null
      opening = Promise.resolve()
        .then(openSession)
        .catch(cause => {
          if (!isClosed())
            resourceDraft.error = cause instanceof Error ? cause.message : String(cause)
          throw cause
        })
        .finally(() => {
          opening = null
          publish()
        })
      publish()
    }
    return opening
  }

  /** Admit a new load epoch; cancels host work from prior epochs. */
  function admitLoads(): WorldLoadEpoch {
    const generation = loads.bump()
    session?.cancelLoadsBefore(generation)
    return { owner, generation }
  }

  function resolveLoadGeneration(epoch?: WorldLoadEpoch): number {
    if (epoch && epoch.owner !== owner) throw new Error('Unknown world load epoch')
    return epoch?.generation ?? loads.generation
  }

  function close(): Promise<void> {
    if (closePromise) return closePromise
    loads.dispose()
    const pending = opening
    const opened = session
    session = null
    closePromise = (async () => {
      try {
        if (opened) await releaseSession(opened, true)
        else {
          await settlePending()
          if (pending) await Promise.allSettled([pending])
          if (lateCloseFailure) throw lateCloseFailure.cause
        }
      } finally {
        resourceDraft.value.occupancy.clear()
        lifetime.dispose()
      }
    })()
    return closePromise
  }

  function performEdits(
    edits: WorldBlockEditInput[],
    dimension?: WorldDimension
  ): Promise<WorldEditSummary> {
    if (isReadonly(worldPath)) return Promise.reject(new Error('This world is read only'))
    if (edits.length === 0) return Promise.resolve({ subChunksTouched: 0, voxelsChanged: 0 })
    const previousAdmission = editAdmission
    const { promise, resolve: releaseAdmission } = Promise.withResolvers<void>()
    editAdmission = promise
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
        if (isReadonly(worldPath)) throw new Error('This world is read only')
        writing = opened.applyEdits(edits, dimension)
      } finally {
        releaseAdmission()
      }
      const summary = await writing
      if (isClosed()) throw closedError()
      if (summary.voxelsChanged > 0) {
        draftJournal.markChanged(edits, dimension ?? 'overworld')
        editEpoch++
        resourceDraft.dirty = true
        resourceDraft.revision++
        publish()
      }
      const page = resourceDraft.value.occupancy.page
      if (page) page.key = ''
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
      publish()
      return summary
    })()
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
    restoredGeneration: heldWhileHidden(fields.restoredGeneration),
    takeRecoveredEdits: dimension => {
      const cells = recoveredEdits.get(dimension) ?? []
      recoveredEdits.delete(dimension)
      return cells
    },
    value: resourcePort(() => read().value),
    revision: resourcePort(fields.revision),
    loading: resourcePort(fields.loading),
    error: resourcePort(fields.error),
    dirty: resourcePort(fields.dirty),
    open: async () => {
      await ensureSession()
    },
    close,
    admitLoads,
    loadRegions: async (regions, dimension, epoch, options) => {
      if (regions.length === 0 && !options?.sections?.length) return []
      const requestGeneration = resolveLoadGeneration(epoch)
      const outcomes = await (
        await ensureSession()
      ).loadRegions(regions, dimension, requestGeneration, options)
      if (loads.disposed || requestGeneration < loads.generation) {
        throw new DOMException('Obsolete world preview generation', 'AbortError')
      }
      return outcomes
    },
    applyEdits: (edits, dimension) => mutate(() => performEdits(edits, dimension)),
    readBlocks: async (min, max, dimension) => {
      // Reads observe the staged overlay, so they wait for earlier edits.
      await settlePending()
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
        resourceDraft.value.descriptor = descriptor
        resourceDraft.revision++
        publish()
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
      const occupancy = resourceDraft.value.occupancy
      if (requestKey === occupancy.page?.key) return
      const opened = await ensureSession()
      const entries = await opened.listRegionOccupancy(centerX, centerZ, radius, dimension)
      if (isClosed()) throw closedError()
      if (viewedDimension && viewedDimension !== (dimension ?? 'overworld')) return
      for (let regionZ = centerZ - radius; regionZ <= centerZ + radius; regionZ++) {
        for (let regionX = centerX - radius; regionX <= centerX + radius; regionX++) {
          occupancy.delete(regionX, regionZ)
        }
      }
      for (const entry of entries) {
        occupancy.set(entry.regionX, entry.regionZ, entry.columnMask)
      }
      occupancy.page = { key: requestKey, centerX, centerZ, radius }
      resourceDraft.revision++
      publish()
    },
    flush,
    hasPendingWork,
    save: () =>
      mutate(async () => {
        if (isReadonly(worldPath)) return false
        if (!resourceDraft.dirty) return false
        const savedEpoch = editEpoch
        resourceDraft.error = null
        publish()
        try {
          const opened = await ensureSession()
          if (isReadonly(worldPath)) return false
          await opened.save()
          if (editEpoch === savedEpoch) {
            resourceDraft.dirty = false
            draftJournal.clear()
            publish()
          }
          return true
        } catch (cause) {
          resourceDraft.error = cause instanceof Error ? cause.message : String(cause)
          publish()
          throw cause
        }
      }),
    revert: () =>
      replaceOverlay(async () => {
        if (!resourceDraft.dirty) return false
        resourceDraft.error = null
        publish()
        try {
          const opened = await ensureSession()
          await opened.revert()
          resourceDraft.value.occupancy.clear()
          resourceDraft.value.descriptor = emptyDescriptor()
          resourceDraft.dirty = false
          draftJournal.clear()
          recoveredEdits.clear()
          resourceDraft.revision++
          publish()
          return true
        } catch (cause) {
          resourceDraft.error = cause instanceof Error ? cause.message : String(cause)
          publish()
          throw cause
        }
      }),
    captureSessionDraft: async () => {
      for (let attempt = 0; attempt < 3; attempt++) {
        await flush()
        if (!resourceDraft.dirty) return null
        const epoch = editEpoch
        const draft = await draftJournal.capture(await ensureSession(), worldPath)
        if (epoch === editEpoch) return { type: WORLD_DRAFT, value: draft }
      }
      throw new Error('World edits are still changing. The next recovery checkpoint will retry.')
    },
    restoreSessionDraft: input => {
      const draft = parseWorldDraft(input, worldPath)
      if (!draft || resourceDraft.dirty || hasPendingWork() || isClosed())
        return Promise.resolve(false)
      return replaceOverlay(async () => {
        const epoch = editEpoch
        const opened = await ensureSession()
        const replay = await planWorldRecovery(opened, draft)
        if (!replay) return false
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
          resourceDraft.value.occupancy.clear()
          resourceDraft.restoredGeneration++
          resourceDraft.revision++
          publish()
          return true
        } catch (cause) {
          try {
            await opened.revert()
            resourceDraft.dirty = false
            draftJournal.clear()
            recoveredEdits.clear()
            resourceDraft.restoredGeneration++
            publish()
          } catch (rollback) {
            throw new AggregateError([cause, rollback], 'World recovery and rollback both failed', {
              cause: rollback
            })
          }
          throw cause
        }
      })
    },
    dispose: () => {
      void close()
    }
  }
  return resource
}
