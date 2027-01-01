import { createSignal, onCleanup } from '@solidjs/signals'
import { mapConcurrent } from '@salplabs/task-queue'
import { isCancellation } from '@salplabs/ide-runtime/protocol'
import type { EditContext } from './worldEdits'
import type { Cell, StudioEdit } from '../engine/studioTypes'
import type { RegionSink } from '../engine/studioSource'
import {
  MAX_WORLD_OCCUPANCY_RADIUS,
  WORLD_CHUNK_AXIS as CHUNK,
  WORLD_RENDER_REGION_AXIS as REGION_CHUNKS,
  WORLD_RENDER_SECTION_HEIGHT as SECTION_HEIGHT
} from '@salplabs/protocol'
import type { WorldRegionMesh, WorldRegionOutcome } from '@salplabs/ide-runtime/protocol'
import { createWorldPicks } from './worldPicks'
import {
  coarseWorldRegions,
  desiredWorldColumns,
  MAX_WORLD_LOD
} from '~/features/world/model/worldStreaming'

const REGION_BLOCKS = CHUNK * REGION_CHUNKS
// Small batches with more of them in flight: the nearest regions arrive
// first instead of waiting for the slowest region of a large batch.
const MAX_CONCURRENT_BATCHES = 4
const REGIONS_PER_BATCH = 4
/**
 * Distant terrain takes one small request at a time, so it never delays
 * the full-detail regions around the camera or keeps the service busy.
 */
const COARSE_REGIONS_PER_BATCH = 4
/**
 * Maximum departed full-detail regions kept visible while waiting for their
 * coarse replacements. Beyond this cap, departing regions drop immediately so
 * continuous flight never leaks full-detail geometry, models or pick tables.
 */
const MAX_LINGERING_REGIONS = 8
/** Region lists are fetched in pages snapped to this grid, in regions. */
export const OCCUPANCY_PAGE = 4
export const MAX_PAGED_FAR_RADIUS = MAX_WORLD_OCCUPANCY_RADIUS - OCCUPANCY_PAGE / 2
const DORMANT_BUDGET_BYTES = 192 * 1024 * 1024

/** Section refreshes in flight for one edit. */
const EDIT_CONCURRENCY = 8

type RegionMeshes = Map<number | undefined, WorldRegionMesh>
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

export function createWorldRegions(options: {
  hasCamera(): boolean
  occupancy(): { get(x: number, z: number): number | undefined } | undefined
  isCurrent(context: EditContext): boolean
  setLoadError(error: string): void
  schedule(): void
}) {
  const { isCurrent, setLoadError, schedule } = options
  const [revision, setRevision] = createSignal(0)
  let staleSections: [number, number, number][] = []
  const [editRefreshError, setEditRefreshError] = createSignal<string | null>(null)
  const [stats, setStats] = createSignal({ regions: 0, coarse: 0, loading: 0, dormantMegabytes: 0 })
  const picks = createWorldPicks()
  const { blockAt, isSolid, usedBlocks } = picks
  const loaded = new Map<string, RegionMeshes>()
  // Only an outstanding detail request needs to remember intervening edits.
  const loading = new Map<string, Set<number> | null>()
  /** Distant regions at a coarse level of detail; they carry no picks. */
  const coarse = new Map<string, WorldRegionMesh>()
  // An invalidated request holds its batch slot until it settles.
  const coarseLoading = new Map<string, number | null>()
  let wantedCoarse = new Map<string, number>()
  /**
   * `region key → level` of coarse requests that settled without a mesh (an
   * error or an empty level); they are not requested again until the planned
   * level changes, an edit touches the region or the world reloads.
   */
  const coarseMissing = new Map<string, number>()
  /** Wanted regions whose full-detail load failed; they keep their coarse level. */
  const detailFailed = new Set<string>()
  let detailBatches = 0
  const dormant = new Map<string, RegionMeshes>()
  let dormantBytes = 0
  let sink: RegionSink | null = null
  let wantedRegions = new Map<string, [number, number]>()

  onCleanup(() => {
    sink = null
  })
  function hasColumn(chunkX: number, chunkZ: number): boolean | undefined {
    const regionX = Math.floor(chunkX / REGION_CHUNKS)
    const regionZ = Math.floor(chunkZ / REGION_CHUNKS)
    const localX = chunkX - regionX * REGION_CHUNKS
    const localZ = chunkZ - regionZ * REGION_CHUNKS
    const mask = options.occupancy()?.get(regionX, regionZ)
    if (mask === undefined) return undefined
    return (mask & (1 << (localZ * REGION_CHUNKS + localX))) !== 0
  }

  function canEditColumn(chunkX: number, chunkZ: number) {
    return (
      loaded.has(
        regionKey(Math.floor(chunkX / REGION_CHUNKS), Math.floor(chunkZ / REGION_CHUNKS))
      ) || hasColumn(chunkX, chunkZ) === false
    )
  }
  /** Show one section; streamed sections `fade` in, edited ones swap at once. */
  function installRegion(key: string, mesh: WorldRegionMesh, fade = false) {
    detailFailed.delete(key)
    let meshes = loaded.get(key)
    if (!meshes) {
      meshes = new Map()
      loaded.set(key, meshes)
    }
    picks.remove(meshes.get(mesh.sectionY))
    meshes.set(mesh.sectionY, mesh)
    picks.add(mesh)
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

  function takeDormant(key: string) {
    const meshes = dormant.get(key)
    if (meshes) {
      dormant.delete(key)
      dormantBytes -= regionBytes(meshes)
    }
    return meshes
  }

  function uninstallRegion(key: string, keepDormant: boolean, fade = keepDormant) {
    const meshes = loaded.get(key)
    loaded.delete(key)
    detailFailed.delete(key)
    if (!meshes) return
    for (const mesh of meshes.values()) {
      sink?.remove(uploadKey(key, mesh.sectionY), { fade })
      picks.remove(mesh)
    }
    if (keepDormant) {
      dormant.set(key, meshes)
      dormantBytes += regionBytes(meshes)
      while (dormantBytes > DORMANT_BUDGET_BYTES) {
        const oldest = dormant.keys().next().value as string | undefined
        if (oldest === undefined) break
        takeDormant(oldest)
      }
    }
  }

  function register(outcomes: WorldRegionOutcome[], visibleOnly = false) {
    let changed = false
    const coarseToRemove = new Set<string>()
    const failed = new Set<string>()
    for (const outcome of outcomes) {
      const key = regionKey(outcome.regionX, outcome.regionZ)
      if (visibleOnly) {
        if (!wantedRegions.has(key)) continue
        const edited = loading.get(key)
        const section = outcome.sectionY ?? outcome.mesh?.sectionY
        // An empty region would also remove all edited sections.
        if (edited && (section === undefined || edited.has(section))) continue
      }
      if (outcome.error) setLoadError(outcome.error)
      takeDormant(key)
      // Streamed regions fade in over the coarse level they replace.
      if (outcome.mesh) installRegion(key, outcome.mesh, visibleOnly)
      else if (outcome.sectionY !== undefined) {
        const meshes = loaded.get(key)
        const previous = meshes?.get(outcome.sectionY)
        if (previous) picks.remove(previous)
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
      setRevision(previous => previous + 1)
    }
    updateStats()
  }

  function registerCoarse(outcomes: WorldRegionOutcome[]) {
    let changed = false
    for (const outcome of outcomes) {
      const key = regionKey(outcome.regionX, outcome.regionZ)
      const level = wantedCoarse.get(key)
      // Superseded by a level change, full detail or leaving the far range.
      if (level === undefined || level !== outcome.lod || coarseLoading.get(key) !== level) continue
      if (!outcome.mesh) {
        // Settled without geometry: report errors and stop asking for it.
        if (outcome.error) setLoadError(outcome.error)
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
      setRevision(previous => previous + 1)
    }
    updateStats()
  }

  function updateStats() {
    setStats({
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
    for (const key of loaded.keys()) {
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
    for (const key of coarse.keys()) {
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
  function planCoarse(centerX: number, centerZ: number, detailChunks: number, farDistance: number) {
    const far = Math.min(farDistance, MAX_PAGED_FAR_RADIUS * REGION_CHUNKS - 2)
    if (far <= detailChunks + 1) return new Map<string, number>()
    const x = (centerX + 0.5) * CHUNK
    const z = (centerZ + 0.5) * CHUNK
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
      if (level === null) continue
      const [regionX, regionZ] = key.split(',').map(Number) as [number, number]
      const cell = cellAt(regionX, regionZ)
      if (cell >= 0) cells[cell] = (cells[cell]! & DETAILED) | (level + 1)
    }
    const occupancy = options.occupancy()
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

  function loadBatch(
    context: EditContext,
    batch: Array<[string, [number, number]]>,
    level?: number
  ) {
    if (level === undefined) {
      detailBatches++
      for (const [key] of batch) loading.set(key, null)
    } else {
      for (const [key] of batch) coarseLoading.set(key, level)
    }
    void context.resource
      .loadRegions(
        batch.map(([, region]) => region),
        context.dimension,
        context.epoch,
        level === undefined ? { partitioned: true } : { lod: level }
      )
      .then(outcomes => {
        if (!isCurrent(context)) return
        if (level === undefined) register(outcomes, true)
        else registerCoarse(outcomes)
      })
      .catch(cause => {
        if (!isCurrent(context)) return
        if (isCancellation(cause) || String(cause).includes('superseded')) return
        if (level !== undefined) {
          let current = false
          for (const [key] of batch) {
            if (coarseLoading.get(key) !== level) continue
            current = true
            coarseMissing.set(key, level)
          }
          if (!current) return
        }
        setLoadError(cause instanceof Error ? cause.message : String(cause))
      })
      .finally(() => {
        if (!isCurrent(context)) return
        if (level === undefined) {
          detailBatches--
          for (const [key] of batch) loading.delete(key)
        } else coarseLoading.clear()
        updateStats()
        schedule()
      })
  }

  function plan(
    centerX: number,
    centerZ: number,
    radius: number,
    far: number,
    context?: EditContext
  ) {
    const centerRegionX = Math.floor(centerX / REGION_CHUNKS)
    const centerRegionZ = Math.floor(centerZ / REGION_CHUNKS)
    const regionRadius = Math.ceil((radius + 2) / REGION_CHUNKS)
    wantedRegions = collectWantedRegions(centerX, centerZ, radius)
    wantedCoarse = planCoarse(centerX, centerZ, radius, far)
    // Prune regions that left the view; keep their meshes for a quick return.
    let changed = pruneFarRegions(centerRegionX, centerRegionZ, regionRadius)
    if (!context) {
      if (changed) {
        setRevision(previous => previous + 1)
        updateStats()
      }
      return
    }
    const pending = [...wantedRegions.entries()]
      .filter(([key]) => !loaded.has(key) && !loading.has(key))
      .sort(
        ([, a], [, b]) =>
          (a[0] - centerRegionX) ** 2 +
          (a[1] - centerRegionZ) ** 2 -
          ((b[0] - centerRegionX) ** 2 + (b[1] - centerRegionZ) ** 2)
      )
    for (const [key] of pending) {
      const cached = takeDormant(key)
      if (!cached) continue
      if (!cached.size) loaded.set(key, new Map())
      for (const mesh of cached.values()) installRegion(key, mesh, true)
      removeCoarse(key)
      changed = true
    }
    if (changed) {
      setRevision(previous => previous + 1)
    }
    const toLoad = pending.filter(([key]) => !loaded.has(key))
    while (toLoad.length && detailBatches < MAX_CONCURRENT_BATCHES) {
      loadBatch(context, toLoad.splice(0, REGIONS_PER_BATCH))
    }
    if (!coarseLoading.size) loadCoarse(context, toLoad.length === 0)
    updateStats()
  }

  function loadCoarse(context: EditContext, includeDistant: boolean) {
    // Replace lingering detail first. Distant regions can fill spare slots at
    // the same level once all nearby detail requests have been sent.
    const batch: Array<[string, [number, number]]> = []
    let level: number | undefined
    for (let pass = 0; pass < (includeDistant ? 2 : 1); pass++) {
      for (const [key, lod] of wantedCoarse) {
        if (level !== undefined && level !== lod) continue
        if (loaded.has(key) !== (pass === 0)) continue
        if (coarse.get(key)?.lod === lod || coarseMissing.get(key) === lod) continue
        level = lod
        const [x, z] = key.split(',').map(Number) as [number, number]
        batch.push([key, [x, z]])
        if (batch.length === COARSE_REGIONS_PER_BATCH) return loadBatch(context, batch, level)
      }
    }
    if (level !== undefined) loadBatch(context, batch, level)
  }

  function reset(ready: boolean) {
    setEditRefreshError(null)
    staleSections = []
    for (const key of loaded.keys()) uninstallRegion(key, false)
    loading.clear()
    coarse.clear()
    coarseLoading.clear()
    coarseMissing.clear()
    detailFailed.clear()
    wantedCoarse.clear()
    detailBatches = 0
    dormant.clear()
    dormantBytes = 0
    picks.clear()
    wantedRegions.clear()
    updateStats()
    sink?.clear()

    if (ready) setRevision(previous => previous + 1)
  }
  async function refreshChangedCells(edits: StudioEdit[], context: EditContext) {
    // A successful refresh elsewhere must not hide an earlier failed section.
    staleSections = sectionsForCells(edits, staleSections)
    try {
      await refreshEdits(staleSections, context)
      if (isCurrent(context)) {
        staleSections = []
        setEditRefreshError(null)
      }
    } catch (cause) {
      if (isCurrent(context))
        setEditRefreshError(cause instanceof Error ? cause.message : String(cause))
    }
  }

  async function refreshEdits(sections: [number, number, number][], context: EditContext) {
    const { resource, dimension } = context
    let rebuildCoarse = false
    for (const [x, y, z] of sections) {
      const key = regionKey(x, z)
      const edited = loading.get(key)
      if (edited === null) loading.set(key, new Set([y]))
      else edited?.add(y)
      if (coarseLoading.has(key)) coarseLoading.set(key, null)
      else if (wantedCoarse.has(key)) rebuildCoarse = true
      if (!wantedRegions.has(key)) removeCoarse(key, false)
      coarseMissing.delete(key)
      // An off-screen neighbor can be affected by the face/AO halo as well.
      takeDormant(key)
    }
    if (rebuildCoarse) schedule()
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
    const hasCamera = options.hasCamera()
    const active = outcomes.flat().filter(({ regionX, regionZ }) => {
      const key = regionKey(regionX, regionZ)
      return !hasCamera || loaded.has(key) || wantedRegions.has(key)
    })
    register(active)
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

  return {
    plan,
    reset,
    refresh: refreshChangedCells,
    attach,
    canEditColumn,
    bounds: picks.bounds,
    blockAt,
    isSolid,
    usedBlocks,
    revision,
    stats,
    editRefreshError
  }
}
