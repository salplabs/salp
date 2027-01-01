import { createLifetime, type Lifetime } from '~/shared/owner'
import { createEffect } from '@solidjs/signals'
import { createSignal, createMemo, untrack, refresh, until, onCleanup } from '@solidjs/signals'
import type { Accessor } from '@solidjs/signals'
import { isCancellation } from '@salplabs/ide-runtime/protocol'
import {
  WORLD_CHUNK_AXIS as CHUNK,
  WORLD_RENDER_REGION_AXIS as REGION_CHUNKS
} from '@salplabs/protocol'
import type { WorldDimension } from '@salplabs/ide-runtime/protocol'
import { createWorldRegions, MAX_PAGED_FAR_RADIUS, OCCUPANCY_PAGE } from './worldRegions'
import { worldVoxelData } from '~/features/world/worldColumns'
import type { WorldLoadEpoch, WorldPreviewResource } from '~/features/world/worldResource'
import { type VoxelStudioSource } from '../engine/studioSource'
import { createWorldEdits, type EditContext } from './worldEdits'
import {
  AIR,
  boxVolume,
  type ReadCell,
  cloneBlock,
  type Box,
  type Cell,
  type StudioBlock
} from '../engine/studioTypes'
import {
  beginWorldStream,
  disposeWorldStream,
  finishWorldStream,
  initialWorldStream,
  queueWorldStream,
  worldStreamIsCurrent
} from './worldStreamState'

const READ_VOLUME = 1_500_000
const WORLD_DIMENSION_LIMITS: Record<string, { min: number; max: number }> = {
  overworld: { min: -64, max: 319 },
  nether: { min: 0, max: 127 },
  the_end: { min: 0, max: 255 }
}

/**
 * Studio source over a retained world session. Region meshes stream around
 * the camera; edits are staged in the session and saved with the workbench.
 */
export function createWorldStudioSource(
  options: Parameters<typeof createWorldStudioSourceController>[0]
) {
  const lifetime = createLifetime()
  return lifetime.run(() => createWorldStudioSourceController(options, lifetime))
}

function createWorldStudioSourceController(
  options: {
    readonly?: () => boolean
    resource: () => WorldPreviewResource | undefined
    dimension: Accessor<WorldDimension>
    renderDistance: () => number
    /** Chunks of simplified distant terrain; at most the render distance disables it. */
    farDistance?: () => number
  },
  lifetime: Lifetime
): VoxelStudioSource & {
  stats: Accessor<{
    regions: number
    coarse: number
    loading: number
    dormantMegabytes: number
  }>
  reset: () => Promise<void>
} {
  const renderDistance = createMemo(options.renderDistance)
  const farDistance = createMemo(() => options.farDistance?.() ?? 0)
  const [historyGeneration, setHistoryGeneration] = createSignal(0)
  const [loadError, setLoadError] = createSignal<string | null>(null)
  let camera: Cell | null = null
  let lastCameraRegion = ''
  const streamState = initialWorldStream()
  let loadEpoch: WorldLoadEpoch | undefined
  const resetLifetime = new AbortController()
  onCleanup(() => {
    disposeWorldStream(streamState)
    resetLifetime.abort()
  })
  const regions = createWorldRegions({
    hasCamera: () => !!camera,
    occupancy: () => options.resource()?.value.value?.occupancy,
    isCurrent,
    setLoadError,
    schedule: () => queueWorldStream(streamState, runStream)
  })
  const { blockAt, isSolid, usedBlocks, revision, stats, editRefreshError } = regions
  const edits = createWorldEdits({
    dimension: options.dimension,
    editContext,
    isCurrent,
    refresh: regions.refresh
  })
  const generation = () => streamState.loads.generation
  const disposed = () => streamState.phase === 'disposed'

  type Metadata = {
    resource: WorldPreviewResource | undefined
    dimension: WorldDimension
    error: string | null
  }
  const metadata = createMemo(
    async (): Promise<Metadata> => {
      const resource = options.resource(),
        dimension = options.dimension()
      void resource?.restoredGeneration?.()
      if (!resource) return { resource, dimension, error: null }
      try {
        await untrack(() => resource.reloadSummaries(dimension))
        return { resource, dimension, error: null }
      } catch (cause) {
        return {
          resource,
          dimension,
          error: cause instanceof Error ? cause.message : String(cause)
        }
      }
    },
    { loadingValue: null }
  )
  let admitted: Metadata | null = null
  const isReady = () =>
    !!admitted?.resource &&
    !admitted.error &&
    admitted.resource === options.resource() &&
    admitted.dimension === options.dimension()
  // The session is open once its metadata is there.
  const damage = createMemo(() => metadata()?.resource?.value.value?.damage ?? null)
  const editable = createMemo(
    () => !options.readonly?.() && !!metadata()?.resource && !metadata()?.error && !damage()
  )
  const loadingMessage = createMemo(() => {
    const resource = options.resource(),
      state = metadata()
    if (!resource) return 'Opening world…'
    if (resource.error.value || state?.error || loadError() || editRefreshError()) return null
    return state?.resource === resource && state.dimension === options.dimension()
      ? null
      : 'Loading world…'
  })
  const error = createMemo(
    () =>
      editRefreshError() ??
      loadError() ??
      metadata()?.error ??
      options.resource()?.error.value ??
      null
  )

  function limits(): Box {
    const range = WORLD_DIMENSION_LIMITS[options.dimension()] ?? WORLD_DIMENSION_LIMITS.overworld!
    return {
      min: { x: -30_000_000, y: range.min, z: -30_000_000 },
      max: { x: 30_000_000, y: range.max, z: 30_000_000 }
    }
  }

  /** Loaded columns and confirmed-empty columns (building into the void) are editable. */
  function canEdit(cell: Cell): boolean {
    if (!isReady()) return false
    const range = limits()
    if (cell.y < range.min.y || cell.y > range.max.y) return false
    const chunkX = Math.floor(cell.x / CHUNK)
    const chunkZ = Math.floor(cell.z / CHUNK)
    return regions.canEditColumn(chunkX, chunkZ)
  }

  function contentBounds(): Box | null {
    const current = regions.bounds()
    if (current) return current
    const descriptor = options.resource()?.value.value?.descriptor
    if (descriptor && descriptor.anchorX !== null && descriptor.anchorZ !== null) {
      const x = descriptor.anchorX * CHUNK
      const z = descriptor.anchorZ * CHUNK
      return { min: { x: x - 16, y: 40, z: z - 16 }, max: { x: x + 31, y: 80, z: z + 31 } }
    }
    return null
  }

  /** Building in empty space starts on the lowest loaded layer (or sea level). */
  function planeY(): number {
    const current = regions.bounds()
    return current ? current.min.y : options.dimension() === 'overworld' ? 64 : 32
  }

  async function runStream() {
    const resource = options.resource()
    if (!resource || !isReady() || !camera || disposed()) return
    const requestGeneration = beginWorldStream(streamState)
    if (requestGeneration === null) return
    try {
      const centerX = Math.floor(camera.x / CHUNK)
      const centerZ = Math.floor(camera.z / CHUNK)
      const radius = renderDistance()
      const regionRadius = Math.ceil((radius + 2) / REGION_CHUNKS)
      const farRadius = Math.min(
        MAX_PAGED_FAR_RADIUS,
        Math.max(regionRadius, Math.ceil((farDistance() + 2) / REGION_CHUNKS))
      )
      const centerRegionX = Math.floor(centerX / REGION_CHUNKS)
      const centerRegionZ = Math.floor(centerZ / REGION_CHUNKS)
      // Fetch region lists in pages snapped to a coarse grid, so crossing a
      // region border reuses the last page instead of listing every region
      // within the far distance again.
      const paged = farDistance() > radius
      const pageRadius = paged ? farRadius + OCCUPANCY_PAGE / 2 : farRadius
      const snap = (value: number) =>
        paged ? Math.round(value / OCCUPANCY_PAGE) * OCCUPANCY_PAGE : value
      await resource.loadRegionOccupancy(
        snap(centerRegionX),
        snap(centerRegionZ),
        pageRadius,
        options.dimension()
      )
      if (!worldStreamIsCurrent(streamState, requestGeneration)) return
      // Camera movement during the occupancy read starts a new nearest-first pass.
      if (Math.floor(camera.x / CHUNK) !== centerX || Math.floor(camera.z / CHUNK) !== centerZ) {
        queueWorldStream(streamState, runStream)
        return
      }
      regions.plan(centerX, centerZ, radius, farDistance(), {
        resource,
        dimension: options.dimension(),
        generation: requestGeneration,
        epoch: loadEpoch
      })
    } catch (cause) {
      if (worldStreamIsCurrent(streamState, requestGeneration) && !isCancellation(cause))
        setLoadError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      if (finishWorldStream(streamState)) queueWorldStream(streamState, runStream)
    }
  }

  function update(position: Cell) {
    camera = position
    const centerX = Math.floor(position.x / CHUNK)
    const centerZ = Math.floor(position.z / CHUNK)
    const radius = renderDistance()
    const far = farDistance()
    const key = `${centerX},${centerZ},${radius},${far}`
    if (key !== lastCameraRegion) {
      lastCameraRegion = key
      regions.plan(centerX, centerZ, radius, far)
      queueWorldStream(streamState, runStream)
    }
  }

  function admitMetadata(state: Metadata | null) {
    if (!state) return
    admitted = state
    const resource = state?.resource
    // Resource owns load admission; stream generation stays local for currency.
    loadEpoch = resource?.admitLoads()
    setHistoryGeneration(streamState.loads.bump())
    edits.clear()
    setLoadError(null)
    lastCameraRegion = ''
    regions.reset(!!resource && !state.error)
    if (!resource || state?.error) return
    edits.recover(resource, state.dimension)
    queueWorldStream(streamState, runStream)
  }
  async function reset() {
    if (resetLifetime.signal.aborted) return
    const previous = untrack(metadata)
    refresh(metadata)
    try {
      await until(
        () => {
          const next = metadata()
          return next !== previous && next
        },
        { signal: resetLifetime.signal }
      )
    } catch (error) {
      // Closing this presentation cancels only its metadata wait. An admitted
      // resource Revert has already completed and keeps its actual result.
      if (!resetLifetime.signal.aborted) throw error
    }
  }

  function editContext(): EditContext | null {
    const resource = options.resource()
    return resource
      ? { resource, dimension: options.dimension(), generation: generation(), epoch: loadEpoch }
      : null
  }

  function isCurrent(context: EditContext): boolean {
    return (
      !disposed() &&
      context.resource === options.resource() &&
      context.dimension === options.dimension() &&
      context.generation === generation()
    )
  }

  async function readBox(box: Box) {
    const resource = options.resource()
    const cells: ReadCell[] = []
    if (!resource || boxVolume(box) > READ_VOLUME) {
      for (let x = box.min.x; x <= box.max.x; x++) {
        for (let y = box.min.y; y <= box.max.y; y++) {
          for (let z = box.min.z; z <= box.max.z; z++)
            cells.push({ x, y, z, block: blockAt({ x, y, z }) ?? AIR })
        }
      }
      return cells
    }
    const read = await resource.readBlocks(
      [box.min.x, box.min.y, box.min.z],
      [box.max.x, box.max.y, box.max.z],
      options.dimension()
    )
    const palette = read.palette.map(block => cloneBlock(block as StudioBlock))
    let offset = 0
    for (let x = box.min.x; x <= box.max.x; x++) {
      for (let y = box.min.y; y <= box.max.y; y++) {
        for (let z = box.min.z; z <= box.max.z; z++) {
          const block = palette[read.indices[offset] ?? 0]
          const voxelData = worldVoxelData(read, offset)
          offset++
          cells.push({
            x,
            y,
            z,
            block: block ?? AIR,
            ...(voxelData ? { voxelData } : {})
          })
        }
      }
    }
    return cells
  }

  lifetime.run(() => createEffect(metadata, state => untrack(() => admitMetadata(state))))
  // Streaming extent is a view preference, independent of source admission and
  // undo ownership. A stationary camera still needs a new nearest-region pass.
  lifetime.run(() =>
    createEffect(
      () => [renderDistance(), farDistance()] as const,
      () =>
        untrack(() => {
          if (camera) update(camera)
        }),
      { defer: true }
    )
  )

  return {
    kind: 'world',
    editable,
    loading: loadingMessage,
    error,
    damage,
    revision,
    historyGeneration,
    historyEpoch: generation,
    stats,
    reset,
    limits,
    contentBounds,
    planeY,
    blockAt,
    isSolid,
    canEdit,
    readBox,
    apply: edits.apply,
    undo: edits.undo,
    redo: edits.redo,
    canUndo: edits.canUndo,
    canRedo: edits.canRedo,
    attach: regions.attach,
    update,
    usedBlocks,
    dispose: lifetime.dispose
  }
}
