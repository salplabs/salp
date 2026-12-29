import type * as Three from '@salpland/scene'
import {
  WorldFrame,
  FADE_MS as TERRAIN_FADE_MS,
  CLOCK_MASK as FADE_CLOCK_MASK,
  type WorldPass,
  type DrawBucket
} from '@salpland/pyrosome/world'
import { VOXEL_QUAD_WORDS } from '@salpland/ide-runtime/protocol'
import { createTerrainArena, type ArenaRange } from './terrainArena'
import {
  ALL_FACES_CONNECTED,
  DistanceOrder,
  buildSectionGrid,
  walkVisibleSections,
  type SectionGrid
} from './terrainVisibility'
import type { VoxelAtlas } from './voxelAtlas'

/** Block size of a world render section, for occlusion culling. */
export const SECTION_SIZE = [64, 32, 64] as const

export type TerrainSectionInput = {
  /** Block-space origin; quad positions are sixteenths relative to it. */
  origin: { x: number; y: number; z: number }
  /** Quad records with materials, ordered solid, cutout, blended. */
  quads: Uint32Array
  /** Strictly opaque quads drawn without alpha discard (Early-Z / HSR). */
  solid: number
  /** Alpha-test cutout quads (leaves, plants, partial shapes). */
  cutout: number
  /** World-space bounds `[minX, minY, minZ, maxX, maxY, maxZ]` in blocks. */
  bounds: readonly [number, number, number, number, number, number]
  /** Grid cell and face connectivity of a world section, for occlusion culling. */
  cell?: { x: number; y: number; z: number; visibility: number }
  /** Distant coarse terrain: cutout quads fill transparent texels with fallback color. */
  far?: boolean
}

type TerrainStats = {
  sections: number
  drawn: number
  culled: number
  quads: number
  drawCalls: number
}

/** A section fading in or out since `start` (`performance.now()` ms). */
type Fade = { start: number; out: boolean }

type Section = {
  key: string
  origin: [number, number, number]
  far: boolean
  fade: Fade | null
  range: ArenaRange | null
  solid: number
  cutout: number
  blended: number
  bounds: Float64Array
  cell: [number, number, number] | null
  visibility: number
}

type PageBuckets = { solid: DrawBucket; cutout: DrawBucket }
type BlendedRun = { page: number; bucket: DrawBucket }

/** Section origins per texture row; a quad's record names its section slot. */
const ORIGIN_ROW = 256
/** Slots fit the 16 spare bits of a quad record's last word. */
const MAX_SECTIONS = 1 << 16
export function createVoxelTerrain(
  three: typeof import('~/shared/preview/scenePrimitives'),
  pass: WorldPass,
  atlas: VoxelAtlas
) {
  const pageBuckets: PageBuckets[] = []
  const blendedRuns: BlendedRun[] = []
  let blendedRunCount = 0

  function createBucket(): DrawBucket {
    return { firsts: new Int32Array(32), counts: new Int32Array(32), length: 0 }
  }

  function pushDraw(bucket: DrawBucket, firstBytes: number, indexCount: number) {
    const at = bucket.length
    // Every quad carries its own section slot. Joining consecutive ranges
    // preserves submission order, even during dithering and alpha blending.
    if (at && bucket.firsts[at - 1]! + bucket.counts[at - 1]! * 4 === firstBytes) {
      bucket.counts[at - 1]! += indexCount
      return
    }
    if (at >= bucket.firsts.length) {
      const nextSize = bucket.firsts.length * 2
      const nextFirsts = new Int32Array(nextSize)
      nextFirsts.set(bucket.firsts)
      bucket.firsts = nextFirsts
      const nextCounts = new Int32Array(nextSize)
      nextCounts.set(bucket.counts)
      bucket.counts = nextCounts
    }
    bucket.firsts[at] = firstBytes
    bucket.counts[at] = indexCount
    bucket.length = at + 1
  }

  const arena = createTerrainArena(
    (page, rows) => {
      pass.page(page, rows)
      pageBuckets[page] ??= {
        solid: createBucket(),
        cutout: createBucket()
      }
    },
    page => pass.page(page, 0)
  )
  // Block origin + distant flag (`.w`) of every section slot, read by the vertex shader.
  let originRows = 0
  let originData = new Int32Array(0)
  /**
   * Store a slot's origin and its w word, growing the origin texture by
   * doublings. The w word holds the distant flag in bit 0, then a fading
   * bit, an outgoing bit and the fade's start time in whole milliseconds.
   */
  function writeOrigin(
    slot: number,
    origin: readonly [number, number, number],
    far: boolean,
    fade: Fade | null = null
  ) {
    const farFlag =
      (far ? 1 : 0) |
      (fade ? 2 | (fade.out ? 4 : 0) | ((Math.floor(fade.start) & FADE_CLOCK_MASK) << 3) : 0)
    if (slot >= originRows * ORIGIN_ROW) {
      let rows = Math.max(16, originRows)
      while (slot >= rows * ORIGIN_ROW) rows *= 2
      const data = new Int32Array(rows * ORIGIN_ROW * 4)
      data.set(originData)
      originRows = rows
      originData = data
    }
    const offset = slot * 4
    originData[offset] = origin[0]
    originData[offset + 1] = origin[1]
    originData[offset + 2] = origin[2]
    originData[offset + 3] = farFlag
    pass.origins(originData, slot)
  }
  const sections: Section[] = []
  const freeIds: number[] = []
  /** Sections with a fade in progress. */
  const fading = new Set<number>()
  let fadedCount = 0
  const byKey = new Map<string, number>()
  let grid: SectionGrid | null = null
  let gridDirty = false
  const walk = { visited: new Uint8Array(0), queue: new Int32Array(0) }
  // Reusable scratch lists so `prepare()` allocates nothing while moving.
  const liveIdList: number[] = []
  const visible: number[] = []
  const others = new DistanceOrder()
  // Only structures and distant LODs need the extra frustum scan when
  // a grid exists. Repartition once per upload batch, never per camera.
  const ungridded: number[] = []
  let drawable = 0
  let partitionDirty = true
  let visibleDirty = true
  let visibleSolid = 0
  let visibleCutout = 0

  let lastFogFar = -1
  const lastViewProjection = new Float64Array(16)
  const stats: TerrainStats = {
    sections: 0,
    drawn: 0,
    culled: 0,
    quads: 0,
    drawCalls: 0
  }

  /**
   * Insert or replace a section; empty quads keep only its occlusion cell.
   * With `fade`, a new section fades in and one it replaces fades out under
   * a temporary key, as a cross-fade; edits replace sections in place.
   */
  function set(key: string, input: TerrainSectionInput, options: { fade?: boolean } = {}) {
    if (options.fade) {
      const replaced = byKey.get(key)
      if (replaced !== undefined) fadeOut(replaced)
    }
    let id = byKey.get(key)
    let section = id === undefined ? undefined : sections[id]
    // A reused slot still holds its previous section's origin.
    const fresh = !section
    if (!section) {
      const slot = freeIds.pop() ?? sections.length
      if (slot >= MAX_SECTIONS) {
        console.warn('Terrain section limit reached; section skipped.')
        return
      }
      id = slot
      section = {
        key,
        origin: [0, 0, 0],
        far: false,
        fade: null,
        range: null,
        solid: 0,
        cutout: 0,
        blended: 0,
        bounds: new Float64Array(6),
        cell: null,
        visibility: ALL_FACES_CONNECTED
      }
      sections[id] = section
      byKey.set(key, id)
      if (options.fade) {
        section.fade = { start: performance.now(), out: false }
        fading.add(id)
      }
    }
    const slot = id!
    const count = input.quads.length / VOXEL_QUAD_WORDS
    const origin: [number, number, number] = [input.origin.x, input.origin.y, input.origin.z]
    const far = input.far === true
    if (
      fresh ||
      far !== section.far ||
      origin[0] !== section.origin[0] ||
      origin[1] !== section.origin[1] ||
      origin[2] !== section.origin[2] ||
      slot >= originRows * ORIGIN_ROW
    )
      writeOrigin(slot, origin, far, section.fade)
    // Each record names its section slot in the high half of its last word.
    const high = slot << 16
    const quads = input.quads
    for (let word = 3; word < quads.length; word += VOXEL_QUAD_WORDS)
      quads[word] = (quads[word]! & 0xffff) | high
    const previous = section.range
    // A material edit can keep its address, the visibility walk and draw buckets.
    const range = previous?.count === count ? previous : count > 0 ? arena.allocate(count) : null
    if (range) pass.upload(range.page, range.start, quads)
    if (previous && previous !== range) arena.release(previous)
    const cell = input.cell
      ? ([input.cell.x, input.cell.y, input.cell.z] as [number, number, number])
      : null
    if (
      section.cell?.[0] !== cell?.[0] ||
      section.cell?.[1] !== cell?.[1] ||
      section.cell?.[2] !== cell?.[2]
    )
      gridDirty = true
    const visibility = input.cell?.visibility ?? ALL_FACES_CONNECTED
    if (fresh || gridDirty || !!previous !== !!range) partitionDirty = true
    if (
      partitionDirty ||
      previous !== range ||
      far !== section.far ||
      section.solid !== input.solid ||
      section.cutout !== input.cutout ||
      visibility !== section.visibility
    )
      visibleDirty = true
    for (let i = 0; !visibleDirty && i < 6; i++)
      if (section.bounds[i] !== input.bounds[i]) visibleDirty = true
    section.origin = origin
    section.far = far
    section.range = range
    section.solid = input.solid
    section.cutout = input.cutout
    section.blended = count - input.solid - input.cutout
    section.bounds.set(input.bounds)
    section.cell = cell
    section.visibility = visibility
  }

  /** Remove a section, or with `fade` let it fade out first. */
  function remove(key: string, options: { fade?: boolean } = {}) {
    const id = byKey.get(key)
    if (id === undefined) return
    if (options.fade) fadeOut(id)
    else removeId(id)
  }

  function removeId(id: number) {
    const section = sections[id]!
    if (section.range) arena.release(section.range)
    if (section.cell) gridDirty = true
    byKey.delete(section.key)
    fading.delete(id)
    sections[id] = undefined as unknown as Section
    freeIds.push(id)
    visibleDirty = true
    partitionDirty = true
  }

  /**
   * Keep drawing section `id` under a temporary key while it fades out, so
   * its key is free for a replacement. It leaves the occlusion grid, whose
   * cells belong to the sections that stay.
   */
  function fadeOut(id: number) {
    const section = sections[id]!
    if (!section.range) {
      removeId(id)
      return
    }
    byKey.delete(section.key)
    section.key = `${section.key}\u0000fading${fadedCount++}`
    byKey.set(section.key, id)
    if (section.cell) {
      section.cell = null
      gridDirty = true
    }
    section.visibility = ALL_FACES_CONNECTED
    section.fade = { start: performance.now(), out: true }
    writeOrigin(id, section.origin, section.far, section.fade)
    // Re-adding keeps `fading` in start order.
    fading.delete(id)
    fading.add(id)
    visibleDirty = true
    partitionDirty = true
  }

  /**
   * End finished fades. The shader derives progress from each start time, so
   * running fades cost nothing here; `fading` is in start order and all fades
   * last equally long, so the walk stops at the first one still running.
   */
  function advanceFades() {
    if (!fading.size) return
    const now = performance.now()
    for (const id of fading) {
      const section = sections[id]!
      const fade = section.fade!
      if (now - fade.start < TERRAIN_FADE_MS) break
      if (fade.out) removeId(id)
      else {
        fading.delete(id)
        section.fade = null
        writeOrigin(id, section.origin, section.far)
        visibleDirty = true
      }
    }
  }

  function clear() {
    for (const id of byKey.values()) removeId(id)
  }

  function partition() {
    partitionDirty = false
    if (gridDirty) {
      gridDirty = false
      liveIdList.length = 0
      for (const id of byKey.values()) if (sections[id]!.cell) liveIdList.push(id)
      grid = buildSectionGrid(liveIdList, cellOf)
    }
    drawable = 0
    ungridded.length = 0
    for (const id of byKey.values()) {
      const section = sections[id]!
      if (!section.range) continue
      drawable++
      if (!grid || !section.cell) ungridded.push(id)
    }
  }

  const frustum = new three.Frustum()
  const viewProjection = new three.Matrix4()
  const box = new three.Box3()
  const position = new three.Vector3()

  function boxVisible(
    minX: number,
    minY: number,
    minZ: number,
    maxX: number,
    maxY: number,
    maxZ: number
  ) {
    box.min.set(minX, minY, minZ)
    box.max.set(maxX, maxY, maxZ)
    return frustum.intersectsBox(box)
  }

  const startCell: [number, number, number] = [0, 0, 0]
  const [w, h, d] = SECTION_SIZE
  const cellOf = (id: number) => sections[id]!.cell
  const visibilityOf = (id: number) => sections[id]!.visibility
  const cellVisible = (x: number, y: number, z: number) =>
    boxVisible(x * w, y * h, z * d, (x + 1) * w, (y + 1) * h, (z + 1) * d)
  const addVisible = (id: number) => {
    if (sections[id]!.range) visible.push(id)
  }

  /** Visible sections: occlusion walk over world sections, frustum for the rest. */
  function prepare(camera: Three.Camera) {
    camera.updateMatrixWorld()
    viewProjection.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse)
    const elements = viewProjection.elements
    let moved = false
    for (let index = 0; index < 16; index++) {
      if (lastViewProjection[index] !== elements[index]) {
        moved = true
        lastViewProjection[index] = elements[index]!
      }
    }
    const fogFar = atlas.fog.fogFar.value
    if (fogFar !== lastFogFar) {
      lastFogFar = fogFar
      moved = true
    }
    if (!moved && !visibleDirty) return
    visibleDirty = false
    frustum.setFromProjectionMatrix(viewProjection)
    if (partitionDirty) partition()
    camera.getWorldPosition(position)
    visible.length = 0
    if (grid) {
      startCell[0] = Math.floor(position.x / w)
      startCell[1] = Math.floor(position.y / h)
      startCell[2] = Math.floor(position.z / d)
      walkVisibleSections(grid, startCell, visibilityOf, cellVisible, addVisible, walk)
    }
    // Sections without a grid cell (coarse levels, structures) use the frustum alone.
    others.length = 0
    const fogFarSq = fogFar > 0 ? fogFar * fogFar : Infinity
    for (let index = 0; index < ungridded.length; index++) {
      const id = ungridded[index]!
      const section = sections[id]!
      const b = section.bounds
      if (section.far) {
        // Skip coarse sections completely hidden beyond the horizon fog.
        const nx = Math.max(b[0]! - position.x, 0, position.x - b[3]!)
        const ny = Math.max(b[1]! - position.y, 0, position.y - b[4]!)
        const nz = Math.max(b[2]! - position.z, 0, position.z - b[5]!)
        if (nx * nx + ny * ny + nz * nz > fogFarSq) continue
      }
      if (!boxVisible(b[0]!, b[1]!, b[2]!, b[3]!, b[4]!, b[5]!)) continue
      const dx = (b[0]! + b[3]!) / 2 - position.x
      const dy = (b[1]! + b[4]!) / 2 - position.y
      const dz = (b[2]! + b[5]!) / 2 - position.z
      others.push(id, dx * dx + dy * dy + dz * dz)
    }
    others.sort()
    for (let index = 0; index < others.length; index++) visible.push(others.at(index))
    // Bucket visible sections by arena page and pass once, so `draw()` only
    // visits non-empty pages instead of scanning every section per page.
    for (let page = 0; page < pageBuckets.length; page++) {
      const buckets = pageBuckets[page]!
      buckets.solid.length = 0
      buckets.cutout.length = 0
    }
    blendedRunCount = 0
    visibleSolid = 0
    visibleCutout = 0
    let visibleBlended = 0
    for (let index = 0; index < visible.length; index++) {
      const section = sections[visible[index]!]!
      const range = section.range!
      const buckets = pageBuckets[range.page]!
      if (section.fade && section.solid + section.cutout > 0) {
        // The opaque pass never discards; fading quads dither in the cut-out
        // pass, solid and cut-out ranges together.
        visibleCutout += section.solid + section.cutout
        pushDraw(buckets.cutout, range.start * 6 * 4, (section.solid + section.cutout) * 6)
        continue
      }
      if (section.solid > 0) {
        visibleSolid += section.solid
        pushDraw(buckets.solid, range.start * 6 * 4, section.solid * 6)
      }
      if (section.cutout > 0) {
        visibleCutout += section.cutout
        pushDraw(buckets.cutout, (range.start + section.solid) * 6 * 4, section.cutout * 6)
      }
    }
    // Blended sections draw farthest first, preserving order across arena pages
    // by grouping only contiguous same-page draws into each multi-draw run.
    let currentRun: BlendedRun | null = null
    for (let index = visible.length - 1; index >= 0; index--) {
      const section = sections[visible[index]!]!
      if (section.blended <= 0) continue
      const range = section.range!
      visibleBlended += section.blended
      if (!currentRun || currentRun.page !== range.page) {
        let run = blendedRuns[blendedRunCount]
        if (!run) {
          run = { page: range.page, bucket: createBucket() }
          blendedRuns.push(run)
        } else {
          run.page = range.page
          run.bucket.length = 0
        }
        blendedRunCount++
        currentRun = run
      }
      pushDraw(
        currentRun.bucket,
        (range.start + section.solid + section.cutout) * 6 * 4,
        section.blended * 6
      )
    }
    stats.sections = drawable
    stats.drawn = visible.length
    stats.culled = drawable - visible.length
    stats.quads = visibleSolid + visibleCutout + visibleBlended
  }

  const frame = new WorldFrame()
  const { data, words } = frame
  for (let i = 0; i < atlas.tints.length; i++) atlas.tints[i]!.toArray(data, 44 + 4 * i)
  function begin(camera: Three.Camera) {
    advanceFades()
    prepare(camera)
    camera.matrixWorldInverse.toArray(data)
    data[12] = data[13] = data[14] = 0
    camera.projectionMatrix.toArray(data, 16)
    for (let i = 0; i < 3; i++) {
      const n = camera.matrixWorld.elements[12 + i]!
      words[32 + i] = Math.floor(n)
      data[36 + i] = n - words[32 + i]!
    }
    words[35] = Math.floor(performance.now()) & FADE_CLOCK_MASK
    const fog = atlas.fog
    data[39] = fog.fogNear.value
    fog.fogColor.value.toArray(data, 40)
    data[43] = fog.fogFar.value
    stats.drawCalls = 0
    pass.begin(frame, atlas.data)
  }
  function draw(blend: boolean) {
    if (blend) {
      for (let i = 0; i < blendedRunCount; i++) {
        const run = blendedRuns[i]!
        stats.drawCalls += pass.draw(run.page, run.bucket, 2)
      }
    } else {
      if (visibleSolid)
        for (let page = 0; page < pageBuckets.length; page++) {
          const b = pageBuckets[page]!.solid
          if (b.length) stats.drawCalls += pass.draw(page, b, 0)
        }
      if (visibleCutout)
        for (let page = 0; page < pageBuckets.length; page++) {
          const b = pageBuckets[page]!.cutout
          if (b.length) stats.drawCalls += pass.draw(page, b, 1)
        }
    }
  }
  function dispose() {
    clear()
    pageBuckets.length = 0
    blendedRuns.length = 0
  }
  return {
    begin,
    draw,
    frustum,
    viewProjection,
    set,
    remove,
    clear,
    has: (key: string) => byKey.has(key),
    /** Whether fades are in progress and need further frames. */
    animating: () => fading.size > 0,
    keys: () => [...byKey.keys()],
    stats: () => ({ ...stats }),
    dispose
  }
}
