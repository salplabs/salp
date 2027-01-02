import type { WorldAtlas } from '@salplabs/pyrosome/world'
import {
  BLOCK_TEXTURE_TILE,
  writeBlockTile,
  TINT_COLORS,
  TINT_KINDS,
  type BlockTexels,
  type TintKind
} from './blockTextures'

const TILE_SIZE = BLOCK_TEXTURE_TILE
const DEFAULT_LAYERS = 256
const MAX_LAYERS = 2048
/** Layers allocated before the first growth (1 MiB of 64×64 tiles). */
const INITIAL_LAYERS = 64
const TABLE_WIDTH = 256
const TABLE_HEIGHT = 16
const MAX_MATERIALS = TABLE_WIDTH * TABLE_HEIGHT
const TILE_BYTES = TILE_SIZE * TILE_SIZE * 4
const ALPHA_MODES = { opaque: 0, alpha_test: 1, blend: 2 } as const

export type VoxelAtlas = ReturnType<typeof createVoxelAtlas>

/**
 * Texture array plus a material table shared by every region mesh.
 *
 * Geometry stores a stable material id per vertex (`textureSlot`). The table
 * maps that id to an atlas layer and a tint, so textures that finish loading
 * later update every region without touching vertex buffers.
 */
export function createVoxelAtlas(
  three: typeof import('~/workbench/preview/scenePrimitives'),
  supportedLayers = DEFAULT_LAYERS
) {
  const layers = Math.max(
    1,
    Math.min(
      Number.isFinite(supportedLayers) ? Math.floor(supportedLayers) : DEFAULT_LAYERS,
      MAX_LAYERS
    )
  )
  // The array starts small and doubles as tiles arrive, so a world pays
  // for the textures it uses instead of the GPU's layer limit.
  const initialCapacity = Math.min(layers, INITIAL_LAYERS)
  let capacity = initialCapacity
  let pixels = new Uint8Array(TILE_BYTES * capacity)
  const tableData = new Uint8Array(MAX_MATERIALS * 4)
  // Untextured fallback RGB per material, read by the terrain shader. Unset
  // entries, including the shared overflow material 0, stay the mesher's
  // neutral gray (`fallback_color` default) instead of black.
  const NEUTRAL_GRAY = 0x80
  const colorData = new Uint8Array(MAX_MATERIALS * 4).fill(NEUTRAL_GRAY)
  const data: WorldAtlas = {
    pixels,
    layers: capacity,
    size: TILE_SIZE,
    uploaded: 0,
    table: tableData,
    colors: colorData,
    version: 0
  }
  let colorsDirty = false
  const slots = new Map<string, number>()
  const materialIds = new Map<string, number>()
  // Zero is available, one is in flight, two is resolved (including missing).
  const state = new Uint8Array(MAX_MATERIALS)
  let nextSlot = 0
  let nextMaterial = 1
  let tableDirty = false
  let atlasDirty = false
  let pendingAtlasLayers = 0
  let lastAtlasUpload = 0
  /** Layers below this index are uploaded; table entries wait for theirs. */
  let uploadedLayers = 0
  // 12-bit material ID and 11-bit layer, held until the actual tile uploads.
  const heldEntries: number[] = []
  const ATLAS_MIPMAP_THROTTLE_MS = 250

  const fog = {
    fogColor: { value: new three.Color(0x9fb6d0) },
    fogNear: { value: 200 },
    fogFar: { value: 600 }
  }
  const tints = TINT_KINDS.map(kind => new three.Vector3(...TINT_COLORS[kind]))

  /** Copy decoded texels into the next layer; tiles of another size resample nearest. */
  function addImage(key: string, texels: BlockTexels): number {
    const existing = slots.get(key)
    if (existing !== undefined) return existing
    if (nextSlot >= capacity && !grow()) return -1
    const offset = nextSlot * TILE_BYTES
    writeBlockTile(pixels, texels, offset)
    const slot = nextSlot++
    slots.set(key, slot)
    atlasDirty = true
    pendingAtlasLayers++
    return slot
  }

  /** Double the layer count (up to the GPU limit), keeping every tile. */
  function grow(): boolean {
    if (capacity >= layers) return false
    resizeLayers(Math.min(layers, capacity * 2))
    return true
  }
  function resizeLayers(next: number) {
    const resized = new Uint8Array(TILE_BYTES * next)
    if (next > capacity) resized.set(pixels)
    pixels = data.pixels = resized
    capacity = data.layers = next
    lastAtlasUpload = 0
  }

  /** Stable id for a block face, assigned before its texture is available. */
  function material(key: string): number {
    const existing = materialIds.get(key)
    if (existing !== undefined) return existing
    if (nextMaterial >= MAX_MATERIALS) return 0
    const id = nextMaterial++
    materialIds.set(key, id)
    return id
  }

  function beginLoad(id: number) {
    if (id <= 0 || state[id] !== 0) return false
    state[id] = 1
    return true
  }
  function retryLoad(id: number) {
    if (state[id] === 1) state[id] = 0
  }

  /** Bind a loaded image to a material id. Every region updates at once. */
  function resolveMaterial(
    id: number,
    imageKey: string,
    texels: BlockTexels,
    tint: TintKind,
    alphaMode: 'opaque' | 'alpha_test' | 'blend' = 'alpha_test'
  ) {
    if (id <= 0 || id >= MAX_MATERIALS || state[id] === 2) return
    const slot = addImage(imageKey, texels)
    state[id] = 2
    if (slot < 0) return
    const offset = id * 4
    // Tint and alpha mode stay inert until the slot is written: the shader
    // treats slot 0 as untextured and draws the fallback color.
    tableData[offset + 2] = Math.max(0, TINT_KINDS.indexOf(tint))
    tableData[offset + 3] = ALPHA_MODES[alphaMode]
    if (slot < uploadedLayers) writeSlot(id, slot)
    else heldEntries.push((slot << 12) | id)
  }

  function writeSlot(id: number, slot: number) {
    const encoded = slot + 1
    const offset = id * 4
    tableData[offset] = encoded & 0xff
    tableData[offset + 1] = (encoded >>> 8) & 0xff
    tableDirty = true
  }

  /** Untextured color for packed terrain, shown until (or unless) a texture resolves. */
  function setFallbackColor(id: number, rgb: number) {
    if (id <= 0 || id >= MAX_MATERIALS) return
    const offset = id * 4
    const r = (rgb >> 16) & 0xff,
      g = (rgb >> 8) & 0xff,
      b = rgb & 0xff
    if (colorData[offset] === r && colorData[offset + 1] === g && colorData[offset + 2] === b)
      return
    colorData[offset] = r
    colorData[offset + 1] = g
    colorData[offset + 2] = b
    colorsDirty = true
  }

  /** Mark a material as permanently untextured (fallback color). */
  function markMissing(id: number) {
    state[id] = 2
  }

  /**
   * Commit pending table and atlas changes to Pyrosome.
   * Returns `true` when new atlas tiles were deferred to avoid regenerating
   * the full texture-array mipmap chain on every streaming frame.
   */
  function flush(now = performance.now()): boolean {
    if (colorsDirty) {
      colorsDirty = false
      data.version++
    }
    let deferred = false
    if (atlasDirty) {
      if (
        lastAtlasUpload === 0 ||
        pendingAtlasLayers >= 16 ||
        now - lastAtlasUpload >= ATLAS_MIPMAP_THROTTLE_MS
      ) {
        atlasDirty = false
        pendingAtlasLayers = 0
        lastAtlasUpload = now
        data.uploaded = nextSlot
        uploadedLayers = nextSlot
        // Point materials at their layers only once those layers upload, so
        // they never sample an empty or stale layer.
        for (const entry of heldEntries) writeSlot(entry & 4095, entry >>> 12)
        heldEntries.length = 0
      } else deferred = true
    }
    if (tableDirty) {
      tableDirty = false
      data.version++
    }
    return deferred
  }

  function setFog(color: number, near: number, far: number) {
    fog.fogColor.value.setHex(color)
    fog.fogNear.value = near
    fog.fogFar.value = far
  }

  function dispose() {
    slots.clear()
    materialIds.clear()
    state.fill(0)
  }

  function clear() {
    // Pack changes invalidate every assignment. Release large CPU and GPU
    // allocations instead of pinning the largest pack ever opened.
    if (capacity > initialCapacity) resizeLayers(initialCapacity)
    else if (nextSlot) data.pixels = pixels = new Uint8Array(TILE_BYTES * capacity)
    data.uploaded = 0
    slots.clear()
    materialIds.clear()
    state.fill(0)
    nextSlot = 0
    nextMaterial = 1
    tableData.fill(0)
    tableDirty = true
    colorData.fill(NEUTRAL_GRAY)
    colorsDirty = true
    atlasDirty = false
    pendingAtlasLayers = 0
    lastAtlasUpload = 0
    uploadedLayers = 0
    heldEntries.length = 0
  }

  function heldBytes() {
    // Both backends allocate every mip level for the full array, including unused layers.
    let bytes =
      pixels.byteLength + state.byteLength + 2 * (tableData.byteLength + colorData.byteLength)
    for (let size = TILE_SIZE; size >= 1; size /= 2) bytes += size * size * 4 * capacity
    return bytes
  }

  return {
    heldBytes,
    data,
    fog,
    tints,
    material,
    beginLoad,
    retryLoad,
    resolveMaterial,
    setFallbackColor,
    markMissing,
    flush,
    setFog,
    clear,
    dispose
  }
}
