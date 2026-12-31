import { createLifetime, type Lifetime } from '~/runtime/owner'
import { createEffect } from '@solidjs/signals'
import { createSignal, createMemo, untrack, refresh, until, onCleanup } from '@solidjs/signals'
import type { Accessor } from '@solidjs/signals'
import { isCancellation } from '@salplabs/ide-runtime/protocol'
import { mapConcurrent } from '@salplabs/task-queue'
import {
  MAX_WORLD_EDITS_PER_REQUEST,
  MAX_WORLD_OCCUPANCY_RADIUS,
  WORLD_CHUNK_AXIS,
  WORLD_RENDER_REGION_AXIS,
  WORLD_RENDER_SECTION_HEIGHT
} from '@salplabs/protocol'
import type {
  McStructureBlock,
  WorldBlockEditInput,
  WorldDimension,
  WorldRegionMesh,
  WorldRegionOutcome
} from '@salplabs/ide-runtime/protocol'
import { worldVoxelData } from '~/features/world/worldDraft'
import type { WorldLoadEpoch, WorldPreviewResource } from '~/features/world/worldResource'
import {
  createPackedWorldPickTable,
  worldPickPaletteAt,
  type WorldPickTable
} from '../../world/model'
import { coarseWorldRegions, desiredWorldColumns, MAX_WORLD_LOD } from '../../world/model'
import {
  PartialVoxelEditError,
  type RegionSink,
  type VoxelStudioSource
} from '../engine/studioSource'
import { CellMap } from '../engine/cellMap'
import {
  AIR,
  blockKey,
  cloneBlock,
  isAirBlock,
  sameBlock,
  type Box,
  type Cell,
  type StudioBlock,
  type StudioEdit
} from '../engine/studioTypes'
import {
  beginWorldStream,
  clearWorldStreamFrame,
  disposeWorldStream,
  finishWorldStream,
  initialWorldStream,
  queueWorldStream,
  worldStreamIsCurrent
} from './worldStreamState'

const CHUNK = WORLD_CHUNK_AXIS
const REGION_CHUNKS = WORLD_RENDER_REGION_AXIS
const REGION_BLOCKS = CHUNK * REGION_CHUNKS
const SECTION_HEIGHT = WORLD_RENDER_SECTION_HEIGHT
// Small batches with more of them in flight: the nearest regions arrive
// first instead of waiting for the slowest region of a large batch.
const MAX_CONCURRENT_BATCHES = 4
const REGIONS_PER_BATCH = 4
/**
 * Distant terrain takes one small request at a time, so it never delays
 * the full-detail regions around the camera or keeps the service busy.
 */
const COARSE_REGIONS_PER_BATCH = 4
const MAX_COARSE_BATCHES = 1
/**
 * Maximum departed full-detail regions kept visible while waiting for their
 * coarse replacements. Beyond this cap, departing regions drop immediately so
 * continuous flight never leaks full-detail geometry, models or pick tables.
 */
const MAX_LINGERING_REGIONS = 8
/** Region lists are fetched in pages snapped to this grid, in regions. */
const OCCUPANCY_PAGE = 4
const MAX_OCCUPANCY_RADIUS = MAX_WORLD_OCCUPANCY_RADIUS
const MAX_PAGED_FAR_RADIUS = MAX_OCCUPANCY_RADIUS - OCCUPANCY_PAGE / 2
const DORMANT_BUDGET_BYTES = 192 * 1024 * 1024
const EDIT_BATCH = MAX_WORLD_EDITS_PER_REQUEST
const READ_VOLUME = 1_500_000
/** Column reads and section refreshes in flight for one edit. */
const EDIT_CONCURRENCY = 8

type HistoryEntry = {
  dimension: WorldDimension
  forward: StudioEdit[]
  inverse: StudioEdit[]
  operation?: 'move'
}
type EditContext = {
  resource: WorldPreviewResource
  dimension: WorldDimension
  generation: number
  epoch: WorldLoadEpoch | undefined
}
type RegionMeshes = Map<number | undefined, WorldRegionMesh>
type PickEntry = { table: WorldPickTable; palette: McStructureBlock[]; solidMask: Uint8Array }

const WORLD_DIMENSION_LIMITS: Record<string, { min: number; max: number }> = {
  overworld: { min: -64, max: 319 },
  nether: { min: 0, max: 127 },
  the_end: { min: 0, max: 255 }
}

function regionKey(x: number, z: number): string {
  return `${x},${z}`
}

function meshBytes(mesh: WorldRegionMesh): number {
  return (
    mesh.quads.byteLength +
    (mesh.modelInstances?.runs.byteLength ?? 0) +
    (mesh.modelInstances?.cells.byteLength ?? 0)
  )
}

/** Clones each distinct block object once; the edits of one call share the copies. */
function sharedCloneBlock(): (block: StudioBlock) => StudioBlock {
  const clones = new Map<StudioBlock, StudioBlock>()
  return block => {
    let clone = clones.get(block)
    if (!clone) clones.set(block, (clone = cloneBlock(block)))
    return clone
  }
}

/** Exact 64×32×64 sections whose one-voxel face/AO halo reads an edit. */
export function sectionsForCells(
  cells: Iterable<Cell>,
  retry: [number, number, number][] = []
): Array<[number, number, number]> {
  const sections = new Map<string, [number, number, number]>()
  for (const section of retry) sections.set(section.join(','), section)
  for (const cell of cells) {
    const minX = Math.floor((cell.x - 1) / REGION_BLOCKS)
    const maxX = Math.floor((cell.x + 1) / REGION_BLOCKS)
    const minY = Math.floor((cell.y - 1) / SECTION_HEIGHT)
    const maxY = Math.floor((cell.y + 1) / SECTION_HEIGHT)
    const minZ = Math.floor((cell.z - 1) / REGION_BLOCKS)
    const maxZ = Math.floor((cell.z + 1) / REGION_BLOCKS)
    for (let x = minX; x <= maxX; x++) {
      for (let y = minY; y <= maxY; y++) {
        for (let z = minZ; z <= maxZ; z++) {
          const key = `${x},${y},${z}`
          if (!sections.has(key)) sections.set(key, [x, y, z])
        }
      }
    }
  }
  return [...sections.values()]
}

function uploadKey(key: string, sectionY: number | undefined) {
  return sectionY === undefined ? key : `${key},${sectionY}`
}

function regionBytes(meshes: RegionMeshes) {
  let bytes = 0
  for (const mesh of meshes.values()) bytes += meshBytes(mesh)
  return bytes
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
  const revision = createSignal(0)
  const historyGeneration = createSignal(0)
  const loadError = createSignal<string | null>(null)
  let staleSections: [number, number, number][] = []
  const editRefreshError = createSignal<string | null>(null)
  const stats = createSignal({ regions: 0, coarse: 0, loading: 0, dormantMegabytes: 0 })
  const tables = new Map<number, Map<number, Map<number | undefined, PickEntry>>>()
  const loaded = new Map<string, RegionMeshes>()
  const loading = new Set<string>()
  /** Distant regions at a coarse level of detail; they carry no picks. */
  const coarse = new Map<string, WorldRegionMesh>()
  /** `region key → level` of coarse requests in flight. */
  const coarseLoading = new Map<string, number>()
  let wantedCoarse = new Map<string, number>()
  /**
   * `region key → level` of coarse requests that settled without a mesh (an
   * error or an empty level); they are not requested again until the planned
   * level changes, an edit touches the region or the world reloads.
   */
  const coarseMissing = new Map<string, number>()
  /** Wanted regions whose full-detail load failed; they keep their coarse level. */
  const detailFailed = new Set<string>()
  const batches = new Set<symbol>()
  const coarseBatches = new Set<symbol>()
  const dormant = new Map<string, RegionMeshes>()
  const sectionVersions = new Map<string, number>()
  // Distinct non-air blocks named by loaded picks, by first sight, and how
  // many loaded picks name each, so `usedBlocks` never walks the picks.
  const blockIds = new Map<string, number>()
  const blockList: StudioBlock[] = []
  let blockCounts = new Uint32Array(64)
  let meshVersion = 0
  let dormantBytes = 0
  let sink: RegionSink | null = null
  let camera: Cell | null = null
  let lastCameraRegion = ''
  const streamState = initialWorldStream()
  let streamFrame: number | null = null
  let wantedRegions = new Map<string, [number, number]>()
  let loadEpoch: WorldLoadEpoch | undefined
  const resetLifetime = new AbortController()
  onCleanup(() => resetLifetime.abort())
  let pickBounds: Box | null = null
  let boundsDirty = false
  const undoStack = [] as HistoryEntry[]
  const redoStack = [] as HistoryEntry[]
  const [historyState, publishHistory] = createSignal({ undo: 0, redo: 0 })
  const notifyHistory = () => publishHistory({ undo: undoStack.length, redo: redoStack.length })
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
    if (resource.error.value || state?.error || loadError[0]() || editRefreshError[0]()) return null
    return state?.resource === resource && state.dimension === options.dimension()
      ? null
      : 'Loading world…'
  })
  const error = createMemo(
    () =>
      editRefreshError[0]() ??
      loadError[0]() ??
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

  function tableAt(x: number, y: number, z: number) {
    const sections = tables.get(Math.floor(z / CHUNK))?.get(Math.floor(x / CHUNK))
    return sections?.get(Math.floor(y / SECTION_HEIGHT)) ?? sections?.get(undefined)
  }

  function blockAt(cell: Cell): StudioBlock | null {
    const entry = tableAt(cell.x, cell.y, cell.z)
    if (!entry) return null
    const index = worldPickPaletteAt(entry.table, cell.x, cell.y, cell.z)
    return index !== undefined && entry.solidMask[index] === 1
      ? (entry.palette[index] ?? null)
      : null
  }

  function isSolid(x: number, y: number, z: number): boolean {
    const entry = tableAt(x, y, z)
    if (!entry) return false
    const index = worldPickPaletteAt(entry.table, x, y, z)
    return index !== undefined && entry.solidMask[index] === 1
  }

  function hasColumn(chunkX: number, chunkZ: number): boolean {
    const regionX = Math.floor(chunkX / REGION_CHUNKS)
    const regionZ = Math.floor(chunkZ / REGION_CHUNKS)
    const localX = chunkX - regionX * REGION_CHUNKS
    const localZ = chunkZ - regionZ * REGION_CHUNKS
    const mask = options.resource()?.value.value?.occupancy.get(regionX, regionZ) ?? 0
    return (mask & (1 << (localZ * REGION_CHUNKS + localX))) !== 0
  }

  /** Loaded columns and confirmed-empty columns (building into the void) are editable. */
  function canEdit(cell: Cell): boolean {
    if (!isReady()) return false
    const range = limits()
    if (cell.y < range.min.y || cell.y > range.max.y) return false
    const chunkX = Math.floor(cell.x / CHUNK)
    const chunkZ = Math.floor(cell.z / CHUNK)
    return (
      loaded.has(
        regionKey(Math.floor(chunkX / REGION_CHUNKS), Math.floor(chunkZ / REGION_CHUNKS))
      ) || !hasColumn(chunkX, chunkZ)
    )
  }

  function ensureBounds(): Box | null {
    if (boundsDirty) {
      boundsDirty = false
      recomputeBounds()
    }
    return pickBounds
  }

  function contentBounds(): Box | null {
    const current = ensureBounds()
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
    const current = ensureBounds()
    return current ? current.min.y : options.dimension() === 'overworld' ? 64 : 32
  }

  function recomputeBounds() {
    let box: Box | null = null
    for (const row of tables.values()) {
      for (const sections of row.values()) {
        for (const { table } of sections.values()) {
          const bounds = table.bounds
          if (!bounds) continue
          if (!box) {
            box = {
              min: { ...bounds.min },
              max: { x: bounds.max.x - 1, y: bounds.max.y - 1, z: bounds.max.z - 1 }
            }
            continue
          }
          box.min.x = Math.min(box.min.x, bounds.min.x)
          box.min.y = Math.min(box.min.y, bounds.min.y)
          box.min.z = Math.min(box.min.z, bounds.min.z)
          box.max.x = Math.max(box.max.x, bounds.max.x - 1)
          box.max.y = Math.max(box.max.y, bounds.max.y - 1)
          box.max.z = Math.max(box.max.z, bounds.max.z - 1)
        }
      }
    }
    pickBounds = box
  }

  /** Show one section; streamed sections `fade` in, edited ones swap at once. */
  function installRegion(key: string, mesh: WorldRegionMesh, fade = false) {
    detailFailed.delete(key)
    let meshes = loaded.get(key)
    if (!meshes) {
      meshes = new Map()
      loaded.set(key, meshes)
    }
    removePickColumns(meshes.get(mesh.sectionY))
    meshes.set(mesh.sectionY, mesh)
    countBlocks(mesh, true)
    if (mesh.pickColumns.length) {
      const solidMask = new Uint8Array(mesh.palette.length)
      for (let index = 0; index < mesh.palette.length; index++) {
        if (!isAirBlock(mesh.palette[index])) solidMask[index] = 1
      }
      for (const column of mesh.pickColumns) {
        let row = tables.get(column.z)
        if (!row) {
          row = new Map()
          tables.set(column.z, row)
        }
        let sections = row.get(column.x)
        if (!sections) {
          sections = new Map()
          row.set(column.x, sections)
        }
        sections.set(mesh.sectionY, {
          table: createPackedWorldPickTable({
            chunkX: column.x,
            chunkZ: column.z,
            yBase: column.yBase,
            layerCount: column.layerCount,
            picks: column.packedPicks
          }),
          palette: mesh.palette,
          solidMask
        })
      }
    }
    sink?.set({ ...sectionUpload(key, mesh), fade })
  }

  function sectionUpload(key: string, mesh: WorldRegionMesh) {
    return {
      key: uploadKey(key, mesh.sectionY),
      origin: { x: mesh.regionX * REGION_BLOCKS, y: 0, z: mesh.regionZ * REGION_BLOCKS },
      mesh,
      palette: mesh.palette,
      ...(mesh.sectionY === undefined
        ? {}
        : {
            section: {
              x: mesh.regionX,
              y: mesh.sectionY,
              z: mesh.regionZ,
              visibility: mesh.visibility
            }
          })
    }
  }

  function coarseKey(key: string) {
    return `${key},lod`
  }

  function coarseUpload(key: string, mesh: WorldRegionMesh) {
    return {
      key: coarseKey(key),
      origin: { x: mesh.regionX * REGION_BLOCKS, y: 0, z: mesh.regionZ * REGION_BLOCKS },
      mesh,
      palette: mesh.palette,
      far: true
    }
  }

  /** Show a coarse level, cross-fading from the level or detail it replaces. */
  function installCoarse(key: string, mesh: WorldRegionMesh) {
    coarse.set(key, mesh)
    sink?.set({ ...coarseUpload(key, mesh), fade: true })
  }

  /** Drop a coarse level; streaming fades it out, edits drop it at once. */
  function removeCoarse(key: string, fade = true) {
    if (!coarse.delete(key)) return
    sink?.remove(coarseKey(key), { fade })
  }

  /** Add or subtract a section's picks from the per-block counts. */
  function countBlocks(mesh: WorldRegionMesh, add: boolean) {
    if (!mesh.pickColumns.length) return
    const perEntry = new Uint32Array(mesh.palette.length)
    for (const column of mesh.pickColumns) {
      const picks = column.packedPicks
      for (let offset = 1; offset < picks.length; offset += 2) perEntry[picks[offset]!]!++
    }
    for (let index = 0; index < perEntry.length; index++) {
      const count = perEntry[index]!
      if (!count) continue
      const block = mesh.palette[index]!
      if (isAirBlock(block)) continue
      const key = blockKey(block)
      let id = blockIds.get(key)
      if (id === undefined) {
        id = blockList.length
        blockIds.set(key, id)
        blockList.push(block)
        if (id >= blockCounts.length) {
          const grown = new Uint32Array(blockCounts.length * 2)
          grown.set(blockCounts)
          blockCounts = grown
        }
      }
      blockCounts[id] = add ? blockCounts[id]! + count : blockCounts[id]! - count
    }
  }

  function removePickColumns(mesh: WorldRegionMesh | undefined) {
    if (!mesh) return
    countBlocks(mesh, false)
    for (const column of mesh.pickColumns) {
      const row = tables.get(column.z)
      const sections = row?.get(column.x)
      sections?.delete(mesh.sectionY)
      if (sections && sections.size === 0) row?.delete(column.x)
      if (row && row.size === 0) tables.delete(column.z)
    }
  }

  function uninstallRegion(key: string, keepDormant: boolean, fade = keepDormant) {
    const meshes = loaded.get(key)
    loaded.delete(key)
    detailFailed.delete(key)
    if (!meshes) return
    for (const mesh of meshes.values()) {
      sink?.remove(uploadKey(key, mesh.sectionY), { fade })
      removePickColumns(mesh)
    }
    if (keepDormant) {
      dormant.set(key, meshes)
      dormantBytes += regionBytes(meshes)
      while (dormantBytes > DORMANT_BUDGET_BYTES) {
        const oldest = dormant.keys().next().value as string | undefined
        if (oldest === undefined) break
        dormantBytes -= regionBytes(dormant.get(oldest)!)
        dormant.delete(oldest)
      }
    }
  }

  function register(
    outcomes: WorldRegionOutcome[],
    requestGeneration: number,
    visibleOnly = false,
    requestVersion = meshVersion
  ) {
    if (!worldStreamIsCurrent(streamState, requestGeneration)) return
    let changed = false
    const coarseToRemove = new Set<string>()
    const failed = new Set<string>()
    for (const outcome of outcomes) {
      const key = regionKey(outcome.regionX, outcome.regionZ)
      if (visibleOnly && !wantedRegions.has(key)) continue
      // An earlier stream response must never overwrite a more recent edit.
      const versionKey = uploadKey(key, outcome.sectionY ?? outcome.mesh?.sectionY)
      if (visibleOnly && (sectionVersions.get(versionKey) ?? 0) > requestVersion) continue
      if (outcome.error) loadError[1](outcome.error)
      const previous = dormant.get(key)
      if (previous) {
        dormantBytes -= regionBytes(previous)
        dormant.delete(key)
      }
      // Streamed regions fade in over the coarse level they replace.
      if (outcome.mesh) installRegion(key, outcome.mesh, visibleOnly)
      else if (outcome.sectionY !== undefined) {
        const meshes = loaded.get(key)
        const previous = meshes?.get(outcome.sectionY)
        if (previous) removePickColumns(previous)
        meshes?.delete(outcome.sectionY)
        sink?.remove(uploadKey(key, outcome.sectionY))
        if (!meshes) loaded.set(key, new Map())
      } else {
        if (loaded.has(key)) uninstallRegion(key, false)
        loaded.set(key, new Map())
      }
      // Drop the coarse placeholder after every section in this batch is queued
      // so the upload queue swaps them without a blank frame. A failed load
      // keeps it: nothing replaces it.
      if (outcome.error && !outcome.mesh) failed.add(key)
      else coarseToRemove.add(key)
      changed = true
    }
    for (const key of failed) if (!coarseToRemove.has(key)) detailFailed.add(key)
    for (const key of coarseToRemove) removeCoarse(key, visibleOnly)
    if (changed) {
      boundsDirty = true
      revision[1](previous => previous + 1)
      notifyHistory()
    }
    updateStats()
  }

  function registerCoarse(outcomes: WorldRegionOutcome[], requestGeneration: number) {
    if (!worldStreamIsCurrent(streamState, requestGeneration)) return
    let changed = false
    for (const outcome of outcomes) {
      const key = regionKey(outcome.regionX, outcome.regionZ)
      const level = wantedCoarse.get(key)
      // Superseded by a level change, full detail or leaving the far range.
      if (level === undefined || level !== outcome.lod) continue
      if (!outcome.mesh) {
        // Settled without geometry: report errors and stop asking for it.
        if (outcome.error) loadError[1](outcome.error)
        coarseMissing.set(key, level)
        continue
      }
      coarseMissing.delete(key)
      installCoarse(key, outcome.mesh)
      // A region that left full detail keeps its sections until now.
      if (loaded.has(key) && !wantedRegions.has(key)) {
        uninstallRegion(key, true)
        changed = true
      }
    }
    // Coarse meshes carry no picks; only removed full detail changes them.
    if (changed) {
      boundsDirty = true
      revision[1](previous => previous + 1)
    }
    updateStats()
  }

  function updateStats() {
    stats[1]({
      regions: loaded.size,
      coarse: coarse.size,
      loading: loading.size + coarseLoading.size,
      dormantMegabytes: Math.round(dormantBytes / 1024 / 1024)
    })
  }

  /**
   * Drop full-detail regions that left the view. Up to [`MAX_LINGERING_REGIONS`]
   * nearest departed regions awaiting a coarse mesh stay mounted so normal
   * transitions avoid holes without leaking full-detail geometry during flight.
   */
  function pruneFarRegions(centerX: number, centerZ: number, radius: number) {
    let changed = false
    const lingering: Array<{ key: string; distance: number }> = []
    for (const key of [...loaded.keys()]) {
      const [x, z] = key.split(',').map(Number) as [number, number]
      if (Math.abs(x - centerX) > radius + 1 || Math.abs(z - centerZ) > radius + 1) {
        const level = wantedCoarse.get(key)
        if (level !== undefined && !coarse.has(key) && coarseMissing.get(key) !== level) {
          const dx = x - centerX
          const dz = z - centerZ
          lingering.push({ key, distance: dx * dx + dz * dz })
          continue
        }
        uninstallRegion(key, true)
        changed = true
      }
    }
    if (lingering.length > MAX_LINGERING_REGIONS) {
      lingering.sort((a, b) => a.distance - b.distance)
      for (let index = MAX_LINGERING_REGIONS; index < lingering.length; index++) {
        uninstallRegion(lingering[index]!.key, true)
        changed = true
      }
    }
    for (const key of [...coarse.keys()]) {
      const awaitingDetail = !loaded.has(key) || detailFailed.has(key)
      if (!wantedCoarse.has(key) && !(wantedRegions.has(key) && awaitingDetail)) {
        removeCoarse(key)
        changed = true
      }
    }
    for (const [key, level] of coarseMissing)
      if (wantedCoarse.get(key) !== level) coarseMissing.delete(key)
    return changed
  }

  /** Occupied full-detail regions covering the desired chunk radius. */
  function collectWantedRegions(centerX: number, centerZ: number, radius: number) {
    const wanted = new Map<string, [number, number]>()
    for (const [x, z] of desiredWorldColumns(centerX, centerZ, radius)) {
      if (!hasColumn(x, z)) continue
      const region: [number, number] = [
        Math.floor(x / REGION_CHUNKS),
        Math.floor(z / REGION_CHUNKS)
      ]
      wanted.set(regionKey(...region), region)
    }
    return wanted
  }

  /** Coarse regions and levels around the camera beyond full detail. */
  function planCoarse(cameraX: number, cameraZ: number, detailChunks: number) {
    const far = Math.min(farDistance(), MAX_PAGED_FAR_RADIUS * REGION_CHUNKS - 2)
    // Plan from the camera's chunk, not its exact block, so levels change
    // only when the camera crosses chunks.
    const x = (Math.floor(cameraX / CHUNK) + 0.5) * CHUNK
    const z = (Math.floor(cameraZ / CHUNK) + 0.5) * CHUNK
    const farBlocks = far * CHUNK
    // One cell per region the planner visits: the level it shows or loads
    // plus one in the low bits, and whether it is detailed, so the per-region
    // checks index an array instead of building string keys.
    const minX = Math.floor((x - farBlocks) / REGION_BLOCKS)
    const minZ = Math.floor((z - farBlocks) / REGION_BLOCKS)
    const width = Math.floor((x + farBlocks) / REGION_BLOCKS) - minX + 1
    const depth = Math.floor((z + farBlocks) / REGION_BLOCKS) - minZ + 1
    const cells = new Uint8Array(Math.max(0, width * depth))
    const cellAt = (regionX: number, regionZ: number) => {
      const column = regionX - minX
      const row = regionZ - minZ
      return column >= 0 && column < width && row >= 0 && row < depth ? row * width + column : -1
    }
    const DETAILED = 8
    for (const [regionX, regionZ] of wantedRegions.values()) {
      const cell = cellAt(regionX, regionZ)
      if (cell >= 0) cells[cell]! |= DETAILED
    }
    for (const mesh of coarse.values()) {
      const cell = cellAt(mesh.regionX, mesh.regionZ)
      if (cell >= 0 && mesh.lod !== undefined)
        cells[cell] = (cells[cell]! & DETAILED) | (mesh.lod + 1)
    }
    // Loading levels win over shown ones; at most a few batches load at once.
    for (const [key, level] of coarseLoading) {
      const [regionX, regionZ] = key.split(',').map(Number) as [number, number]
      const cell = cellAt(regionX, regionZ)
      if (cell >= 0) cells[cell] = (cells[cell]! & DETAILED) | (level + 1)
    }
    const occupancy = options.resource()?.value.value?.occupancy
    const planned = coarseWorldRegions({
      x,
      z,
      detailBlocks: (detailChunks + 1) * CHUNK,
      farBlocks,
      regionBlocks: REGION_BLOCKS,
      occupied: (regionX, regionZ) => (occupancy?.get(regionX, regionZ) ?? 0) !== 0,
      detailed: (regionX, regionZ) => (cells[cellAt(regionX, regionZ)]! & DETAILED) !== 0,
      current: (regionX, regionZ) => {
        const level = cells[cellAt(regionX, regionZ)]! & 7
        return level ? level - 1 : undefined
      }
    })
    return new Map(
      planned.map(
        region => [regionKey(region.x, region.z), Math.min(MAX_WORLD_LOD, region.lod)] as const
      )
    )
  }

  function queueStream() {
    if (!queueWorldStream(streamState)) return
    streamFrame = requestAnimationFrame(() => {
      streamFrame = null
      clearWorldStreamFrame(streamState)
      void runStream()
    })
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
        queueStream()
        return
      }
      wantedRegions = collectWantedRegions(centerX, centerZ, radius)
      wantedCoarse = planCoarse(camera.x, camera.z, radius)
      // Prune regions that left the view; keep their meshes for a quick return.
      let changed = pruneFarRegions(centerRegionX, centerRegionZ, regionRadius)
      const pending = [...wantedRegions.entries()]
        .filter(([key]) => !loaded.has(key) && !loading.has(key))
        .sort(
          ([, a], [, b]) =>
            (a[0] - centerRegionX) ** 2 +
            (a[1] - centerRegionZ) ** 2 -
            ((b[0] - centerRegionX) ** 2 + (b[1] - centerRegionZ) ** 2)
        )
      for (const [key] of pending) {
        const cached = dormant.get(key)
        if (!cached) continue
        dormant.delete(key)
        dormantBytes -= regionBytes(cached)
        if (!cached.size) loaded.set(key, new Map())
        for (const mesh of cached.values()) installRegion(key, mesh, true)
        removeCoarse(key)
        changed = true
      }
      if (changed) {
        boundsDirty = true
        revision[1](previous => previous + 1)
        notifyHistory()
      }
      const toLoad = pending.filter(([key]) => !loaded.has(key))
      while (toLoad.length && batches.size < MAX_CONCURRENT_BATCHES) {
        const batch = toLoad.splice(0, REGIONS_PER_BATCH)
        const request = Symbol()
        const requestVersion = meshVersion
        batches.add(request)
        for (const [key] of batch) loading.add(key)
        void resource
          .loadRegions(
            batch.map(([, region]) => region),
            options.dimension(),
            loadEpoch,
            { partitioned: true }
          )
          .then(outcomes => register(outcomes, requestGeneration, true, requestVersion))
          .catch(cause => {
            if (!worldStreamIsCurrent(streamState, requestGeneration)) return
            if (!isCancellation(cause) && !String(cause).includes('superseded'))
              loadError[1](cause instanceof Error ? cause.message : String(cause))
          })
          .finally(() => {
            if (!worldStreamIsCurrent(streamState, requestGeneration)) return
            batches.delete(request)
            for (const [key] of batch) loading.delete(key)
            updateStats()
            queueStream()
          })
      }
      // Prioritize coarse replacements for lingering departed full-detail
      // regions so moving forward frees them promptly; load distant rings
      // once nearby full-detail has no remaining unsent work.
      const coarseNeeded = [...wantedCoarse].filter(
        ([key, level]) =>
          coarse.get(key)?.lod !== level &&
          coarseLoading.get(key) !== level &&
          coarseMissing.get(key) !== level
      )
      const lingeringCoarse = coarseNeeded.filter(([key]) => loaded.has(key))
      const coarseQueue =
        toLoad.length > 0
          ? lingeringCoarse
          : [...lingeringCoarse, ...coarseNeeded.filter(([key]) => !loaded.has(key))]
      while (coarseQueue.length && coarseBatches.size < MAX_COARSE_BATCHES) {
        const level = coarseQueue[0]![1]
        const batch: Array<[string, [number, number]]> = []
        for (
          let index = 0;
          index < coarseQueue.length && batch.length < COARSE_REGIONS_PER_BATCH;
        ) {
          const [key, entryLevel] = coarseQueue[index]!
          if (entryLevel !== level) {
            index++
            continue
          }
          coarseQueue.splice(index, 1)
          const [x, z] = key.split(',').map(Number) as [number, number]
          batch.push([key, [x, z]])
        }
        const request = Symbol()
        coarseBatches.add(request)
        for (const [key] of batch) coarseLoading.set(key, level)
        void resource
          .loadRegions(
            batch.map(([, region]) => region),
            options.dimension(),
            loadEpoch,
            { lod: level }
          )
          .then(outcomes => registerCoarse(outcomes, requestGeneration))
          .catch(cause => {
            if (!worldStreamIsCurrent(streamState, requestGeneration)) return
            if (!isCancellation(cause) && !String(cause).includes('superseded')) {
              loadError[1](cause instanceof Error ? cause.message : String(cause))
              // Do not retry a failing batch on every frame.
              for (const [key] of batch) coarseMissing.set(key, level)
            }
          })
          .finally(() => {
            if (!worldStreamIsCurrent(streamState, requestGeneration)) return
            coarseBatches.delete(request)
            for (const [key] of batch)
              if (coarseLoading.get(key) === level) coarseLoading.delete(key)
            updateStats()
            queueStream()
          })
      }
      updateStats()
    } catch (cause) {
      if (worldStreamIsCurrent(streamState, requestGeneration) && !isCancellation(cause))
        loadError[1](cause instanceof Error ? cause.message : String(cause))
    } finally {
      if (finishWorldStream(streamState)) queueStream()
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
      wantedRegions = collectWantedRegions(centerX, centerZ, radius)
      wantedCoarse = planCoarse(position.x, position.z, radius)
      // Cancel old queued uploads before waiting for the next occupancy read.
      if (
        pruneFarRegions(
          Math.floor(centerX / REGION_CHUNKS),
          Math.floor(centerZ / REGION_CHUNKS),
          Math.ceil((radius + 2) / REGION_CHUNKS)
        )
      ) {
        boundsDirty = true
        revision[1](previous => previous + 1)
        notifyHistory()
        updateStats()
      }
      queueStream()
    }
  }

  function admitMetadata(state: Metadata | null) {
    if (!state) return
    admitted = state
    const resource = state?.resource
    // Resource owns load admission; stream generation stays local for currency.
    loadEpoch = resource?.admitLoads()
    streamState.loads.bump()
    undoStack.length = 0
    redoStack.length = 0
    historyGeneration[1](previous => previous + 1)
    notifyHistory()
    loadError[1](null)
    editRefreshError[1](null)
    staleSections = []
    for (const key of [...loaded.keys()]) uninstallRegion(key, false)
    loaded.clear()
    loading.clear()
    coarse.clear()
    coarseLoading.clear()
    coarseMissing.clear()
    detailFailed.clear()
    wantedCoarse = new Map()
    batches.clear()
    coarseBatches.clear()
    dormant.clear()
    sectionVersions.clear()
    meshVersion = 0
    dormantBytes = 0
    tables.clear()
    blockCounts.fill(0)
    pickBounds = null
    boundsDirty = false
    lastCameraRegion = ''
    updateStats()
    sink?.clear()
    if (!resource || state?.error) return
    const recovered = resource.takeRecoveredEdits?.(state.dimension) ?? []
    if (recovered.length) {
      const toEdit = (edit: WorldBlockEditInput): StudioEdit => ({
        x: edit.x,
        y: edit.y,
        z: edit.z,
        block:
          edit.block && (edit.block.paletteNbt || !isAirBlock(edit.block as StudioBlock))
            ? cloneBlock(edit.block as StudioBlock)
            : null,
        voxelData: edit.voxelData ?? {}
      })
      undoStack.push({
        dimension: state.dimension,
        forward: recovered.map(cell => toEdit(cell.after)),
        inverse: recovered.map(cell => toEdit(cell.before))
      })
    }
    revision[1](previous => previous + 1)
    notifyHistory()
    queueStream()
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

  /**
   * Exact previous blocks for undo, including blocks hidden in terrain. The
   * result lines up with `edits`.
   */
  async function previousBlocks(edits: StudioEdit[], context: EditContext): Promise<StudioEdit[]> {
    const { resource, dimension } = context
    const columns = new CellMap<number[]>()
    for (let index = 0; index < edits.length; index++) {
      const edit = edits[index]!
      const column = { x: Math.floor(edit.x / CHUNK), y: 0, z: Math.floor(edit.z / CHUNK) }
      const members = columns.get(column)
      if (members) members.push(index)
      else columns.set(column, [index])
    }
    const result: StudioEdit[] = new Array(edits.length)
    await mapConcurrent(columns.values, EDIT_CONCURRENCY, async members => {
      const min = { x: Infinity, y: Infinity, z: Infinity }
      const max = { x: -Infinity, y: -Infinity, z: -Infinity }
      for (const index of members) {
        const edit = edits[index]!
        for (const axis of ['x', 'y', 'z'] as const) {
          min[axis] = Math.min(min[axis], edit[axis])
          max[axis] = Math.max(max[axis], edit[axis])
        }
      }
      // Each read stays within one 16×16 column and the supported Y range.
      const size = { x: max.x - min.x + 1, y: max.y - min.y + 1, z: max.z - min.z + 1 }
      const read = await resource.readBlocks(
        [min.x, min.y, min.z],
        [max.x, max.y, max.z],
        dimension
      )
      const palette = read.palette.map(block =>
        !block.paletteNbt && isAirBlock(block as StudioBlock)
          ? null
          : cloneBlock(block as StudioBlock)
      )
      for (const index of members) {
        const edit = edits[index]!
        const offset = ((edit.x - min.x) * size.y + (edit.y - min.y)) * size.z + (edit.z - min.z)
        const voxelData = worldVoxelData(read, offset)
        result[index] = {
          x: edit.x,
          y: edit.y,
          z: edit.z,
          block: palette[read.indices[offset] ?? 0] ?? null,
          ...(edit.voxelData || voxelData ? { voxelData: voxelData ?? {} } : {})
        }
      }
    })
    return result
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

  async function write(
    edits: StudioEdit[],
    context: EditContext,
    rollback: StudioEdit[] | undefined,
    staged: (accepted: number) => void
  ): Promise<number> {
    const { resource, dimension } = context
    if (!edits.length) return 0
    let changed = 0
    let failure: PartialVoxelEditError | undefined
    const clone = sharedCloneBlock()
    const writeBatch = (cells: StudioEdit[], start: number) => {
      const batch: WorldBlockEditInput[] = cells.slice(start, start + EDIT_BATCH).map(edit =>
        edit.block
          ? {
              x: edit.x,
              y: edit.y,
              z: edit.z,
              block: clone(edit.block),
              ...(edit.voxelData ? { voxelData: edit.voxelData } : {})
            }
          : {
              x: edit.x,
              y: edit.y,
              z: edit.z,
              erase: true,
              ...(edit.voxelData ? { voxelData: edit.voxelData } : {})
            }
      )
      return resource.applyEdits(batch, dimension)
    }
    const counts: number[] = []
    for (let start = 0; start < edits.length; start += EDIT_BATCH) {
      try {
        const summary = await writeBatch(edits, start)
        changed += summary.voxelsChanged
        if (rollback) counts.push(summary.voxelsChanged)
      } catch (cause) {
        if (!changed) throw cause
        let reason = cause
        if (rollback) {
          // Restore from the end so even a failed rollback leaves an undoable prefix.
          while (start > 0) {
            try {
              await writeBatch(rollback, start - EDIT_BATCH)
            } catch (error) {
              reason = new Error(`The move failed and could not be fully restored. ${error}`, {
                cause
              })
              break
            }
            start -= EDIT_BATCH
            changed -= counts.pop()!
          }
          if (!changed) throw cause
        }
        edits = edits.slice(0, start)
        failure = new PartialVoxelEditError(changed, reason)
        break
      }
    }
    if (!isCurrent(context)) {
      if (failure) throw failure
      return changed
    }
    // A mesh request cannot roll back a write the session has already accepted.
    if (changed) staged(edits.length)
    // A successful refresh elsewhere must not hide an earlier failed section.
    staleSections = sectionsForCells(edits, staleSections)
    try {
      await refreshEdits(staleSections, context)
      if (isCurrent(context)) {
        staleSections = []
        editRefreshError[1](null)
      }
    } catch (cause) {
      if (isCurrent(context))
        editRefreshError[1](cause instanceof Error ? cause.message : String(cause))
    }
    if (failure) throw failure
    return changed
  }

  async function refreshEdits(sections: [number, number, number][], context: EditContext) {
    const { resource, dimension } = context
    const version = ++meshVersion
    for (const [x, y, z] of sections) {
      const key = regionKey(x, z)
      sectionVersions.set(uploadKey(key, y), version)
      // Coarse levels of an edited region are rebuilt on their next request.
      if (!wantedRegions.has(key)) removeCoarse(key, false)
      coarseMissing.delete(key)
      // An off-screen neighbor can be affected by the face/AO halo as well.
      const cached = dormant.get(key)
      if (cached) {
        dormantBytes -= regionBytes(cached)
        dormant.delete(key)
      }
    }
    const batches: Array<typeof sections> = []
    for (let start = 0; start < sections.length; start += 64)
      batches.push(sections.slice(start, start + 64))
    const outcomes = await mapConcurrent(batches, EDIT_CONCURRENCY, async batch =>
      isCurrent(context)
        ? resource.loadRegions([], dimension, context.epoch, { partitioned: true, sections: batch })
        : []
    )
    if (!isCurrent(context)) return
    // A section refresh cannot stand in for the full stream after a region left the view.
    const active = outcomes.flat().filter(({ regionX, regionZ }) => {
      const key = regionKey(regionX, regionZ)
      return !camera || loaded.has(key) || wantedRegions.has(key)
    })
    register(active, context.generation)
  }

  async function apply(edits: StudioEdit[], operation?: 'move'): Promise<number> {
    const context = editContext()
    if (!context || !edits.length) return 0
    const previous = await previousBlocks(edits, context)
    if (!isCurrent(context)) return 0
    const forward: StudioEdit[] = []
    const inverse: StudioEdit[] = []
    for (let index = 0; index < edits.length; index++) {
      const edit = edits[index]!
      const before = previous[index]!
      // Replacing a chest/sign removes its block entity, while entities
      // standing in the cell survive ordinary block painting.
      if (
        edit.voxelData === undefined &&
        before.voxelData?.positionData &&
        before.block?.name !== edit.block?.name
      ) {
        const { entities, secondaryBlock } = before.voxelData
        forward.push({
          ...edit,
          voxelData: {
            ...(entities ? { entities } : {}),
            ...(secondaryBlock ? { secondaryBlock } : {})
          }
        })
      } else if (edit.voxelData !== undefined || !sameBlock(before.block, edit.block)) {
        forward.push(edit)
      } else continue
      inverse.push(before)
    }
    if (forward.length > EDIT_BATCH) {
      // Rust allocates identities for one request. Keep every transformed actor
      // in the first request, including on redo, without copying the selection.
      let actors = 0
      for (let i = 0; i < forward.length; i++) {
        const data = forward[i]!.voxelData
        if (!data?.transform || !data.entities?.length) continue
        if (actors === EDIT_BATCH)
          throw new Error('Too many cells contain entities to paste their links together.')
        for (const cells of [forward, inverse]) {
          const earlier = cells[actors]!
          cells[actors] = cells[i]!
          cells[i] = earlier
        }
        actors++
      }
    }
    const changed = await write(forward, context, operation && inverse, accepted => {
      forward.length = inverse.length = accepted
      undoStack.push({ dimension: context.dimension, forward, inverse, operation })
      if (undoStack.length > 128) undoStack.shift()
      redoStack.length = 0
      notifyHistory()
    })
    return isCurrent(context) ? changed : 0
  }

  async function replay(
    from: HistoryEntry[],
    to: HistoryEntry[],
    direction: 'undo' | 'redo'
  ): Promise<boolean> {
    const entry = from[from.length - 1]
    const context = editContext()
    if (!context || !entry || entry.dimension !== context.dimension) return false
    from.pop()
    try {
      const undo = direction === 'undo'
      const rollback = entry.operation && (undo ? entry.forward : entry.inverse)
      await write(undo ? entry.inverse : entry.forward, context, rollback, accepted => {
        if (accepted === entry.forward.length) return
        // Only the prefix crossed the history cursor. Leave the suffix for retry.
        to.push({
          dimension: entry.dimension,
          operation: entry.operation,
          forward: entry.forward.splice(0, accepted),
          inverse: entry.inverse.splice(0, accepted)
        })
      })
      if (!isCurrent(context)) return false
      to.push(entry)
      notifyHistory()
      return true
    } catch (cause) {
      if (isCurrent(context)) {
        from.push(entry)
        notifyHistory()
      }
      throw cause
    }
  }

  async function readBox(box: Box) {
    const resource = options.resource()
    const size = {
      x: box.max.x - box.min.x + 1,
      y: box.max.y - box.min.y + 1,
      z: box.max.z - box.min.z + 1
    }
    const cells: Array<
      Cell & {
        block: StudioBlock
        voxelData?: import('@salplabs/ide-runtime/protocol').VoxelCellData
      }
    > = []
    if (!resource || size.x * size.y * size.z > READ_VOLUME) {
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

  function usedBlocks(): StudioBlock[] {
    const ids: number[] = []
    for (let id = 0; id < blockList.length; id++) if (blockCounts[id]) ids.push(id)
    return ids
      .sort((a, b) => blockCounts[b]! - blockCounts[a]! || a - b)
      .slice(0, 64)
      .map(id => blockList[id]!)
  }

  function attach(next: RegionSink) {
    sink = next
    for (const [key, meshes] of loaded) {
      for (const mesh of meshes.values()) next.set(sectionUpload(key, mesh))
    }
    for (const [key, mesh] of coarse) next.set(coarseUpload(key, mesh))
    return () => {
      if (sink === next) sink = null
    }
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
    revision: revision[0],
    historyGeneration: historyGeneration[0],
    historyEpoch: generation,
    stats: stats[0],
    reset,
    limits,
    contentBounds,
    planeY,
    blockAt,
    isSolid,
    canEdit,
    readBox,
    apply,
    undo: () => replay(undoStack, redoStack, 'undo'),
    redo: () => replay(redoStack, undoStack, 'redo'),
    canUndo: () => {
      void historyState()
      return undoStack[undoStack.length - 1]?.dimension === options.dimension()
    },
    canRedo: () => {
      void historyState()
      return redoStack[redoStack.length - 1]?.dimension === options.dimension()
    },
    attach,
    update,
    usedBlocks,
    dispose: () => {
      disposeWorldStream(streamState)
      lifetime.dispose()
      if (streamFrame !== null) cancelAnimationFrame(streamFrame)
      sink = null
    }
  }
}
