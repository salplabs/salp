import { canvasDataUrl } from '~/shared/image/canvasDataUrl'
import type { BlockModelDefinition, BlockModelMaterial } from './blockModels'
import type { BlockTextureStore } from './blockTextures'
import type { StudioBlock } from './studioTypes'
import { compileBedrockGeometry } from '@salplabs/model-viewer/core'
import { bakeVoxelModel } from './voxelModelGeometry'
import { BLOCK_TEXTURE_TILE, TINT_COLORS, writeBlockTile } from './blockTextures'
import { openTiles, type TileStream } from '@salplabs/pyrosome/tiles'

/** The same compiler, voxel buffers, materials and directional lighting as world/structure. */
export async function prepareBlockModelIcon(
  store: BlockTextureStore,
  block: StudioBlock,
  definition: BlockModelDefinition
) {
  const materials: BlockModelMaterial[] = []
  const buffers = bakeVoxelModel(
    { definition, geometry: compileBedrockGeometry(definition.geometry) },
    block,
    material => {
      if (!material) return 0
      let index = materials.indexOf(material)
      if (index < 0) index = materials.push(material) - 1
      return index + 1
    }
  )
  const textures = await Promise.all(
    materials.map(material => store.loadModel(material.texture, material.firstFrame))
  )
  return { buffers, materials, textures }
}

type Icon = Awaited<ReturnType<typeof prepareBlockModelIcon>>
const tileBytes = BLOCK_TEXTURE_TILE * BLOCK_TEXTURE_TILE * 4
const right = Math.SQRT1_2
const forward = 32 / Math.hypot(32, 26, 32)
const up = 26 / Math.hypot(32, 26, 32)
const slope = up * right
const vertical = 2 * forward * right

/** Borrowed staging storage. Every icon has a fixed view, so project once
 * while packing. No per-icon camera, scene nodes or material bindings. */
export function iconStream() {
  const stream: TileStream = {
    vertices: new Float32Array(),
    count: 0,
    indices: new Uint32Array(),
    solid: 0,
    pixels: new Uint8Array(),
    size: BLOCK_TEXTURE_TILE,
    layers: 0
  }
  let bytes = new Uint8Array()
  return ({ buffers, materials, textures }: Icon) => {
    const { positions, normals, uvs, colors, slots } = buffers
    const count = positions.length / 3
    if (count > stream.vertices.length / 6) {
      stream.vertices = new Float32Array(count * 6)
      bytes = new Uint8Array(stream.vertices.buffer)
    }
    const layers = Math.min(64, materials.length + 1)
    if (stream.pixels.length < tileBytes * layers) {
      stream.pixels = new Uint8Array(tileBytes * layers)
      stream.pixels.fill(255, 0, tileBytes)
    }
    for (let i = 1; i < layers; i++) {
      const texture = textures[i - 1]
      if (texture) writeBlockTile(stream.pixels, texture, i * tileBytes)
    }
    let x0 = Infinity,
      y0 = Infinity,
      z0 = Infinity,
      x1 = -Infinity,
      y1 = -Infinity,
      z1 = -Infinity
    for (let i = 0; i < positions.length; i += 3) {
      const x = positions[i]!,
        y = positions[i + 1]!,
        z = positions[i + 2]!
      x0 = Math.min(x0, x)
      y0 = Math.min(y0, y)
      z0 = Math.min(z0, z)
      x1 = Math.max(x1, x)
      y1 = Math.max(y1, y)
      z1 = Math.max(z1, z)
    }
    const cx = (x0 + x1) / 2,
      cy = (y0 + y1) / 2,
      cz = (z0 + z1) / 2
    // Exact projected extents of the enclosing box for the (32,26,32) view.
    const span = x1 - x0 + z1 - z0
    const scale = 1 / (0.56 * Math.max(right * span, slope * span + vertical * (y1 - y0)) || 8)
    const depth = 1 / (forward * span + up * (y1 - y0) + 1)
    const vertices = stream.vertices
    for (let i = 0; i < count; i++) {
      const j = i * 6,
        k = i * 3,
        x = positions[k]! - cx,
        y = positions[k + 1]! - cy,
        z = positions[k + 2]! - cz
      vertices[j] = right * (x - z) * scale
      vertices[j + 1] = (vertical * y - slope * (x + z)) * scale
      vertices[j + 2] = 0.5 - (forward * (x + z) + up * y) * depth
      vertices[j + 3] = uvs[i * 2]! / 16
      vertices[j + 4] = 1 - uvs[i * 2 + 1]! / 16
      const slot = slots[i]!
      const texture = slot > 0 && slot < layers ? textures[slot - 1] : null
      const tint = texture ? TINT_COLORS[texture.tint] : null
      const ny = normals[k + 1]!
      const shade = ny > 0.5 ? 1 : ny < -0.5 ? 0.5 : Math.abs(normals[k + 2]!) > 0.5 ? 0.82 : 0.66
      const at = j * 4 + 20
      for (let c = 0; c < 3; c++)
        bytes[at + c] = Math.round(shade * (tint ? tint[c]! * 255 : colors[i * 4 + c]!))
      const mode = materials[slot - 1]?.renderMethod
      bytes[at + 3] = texture ? slot | (mode === 'blend' ? 128 : mode === 'alpha_test' ? 64 : 0) : 0
    }
    stream.layers = layers
    stream.count = count
    stream.indices = buffers.indices
    stream.solid = buffers.opaqueCount
    return stream
  }
}

/** One surface per inventory. Draws serialize because they share staging buffers. */
export function createBlockModelIconRenderer(store: BlockTextureStore) {
  let pending = Promise.resolve<string | null>(null)
  let state: Awaited<ReturnType<typeof initialize>> | null = null
  let generation = 0,
    glOnly = false
  async function initialize() {
    const canvas = document.createElement('canvas')
    const pass = await openTiles(
      canvas,
      () => {
        if (state?.canvas === canvas) {
          glOnly = true
          clear()
        }
      },
      glOnly
    )
    return { canvas, pass, pack: iconStream() }
  }
  async function draw(
    block: StudioBlock,
    definition: BlockModelDefinition,
    size: number,
    request: number
  ) {
    const opening =
      state ??
      initialize().then(next => {
        if (generation !== request) {
          next.pass.dispose()
          return null
        }
        return (state = next)
      })
    const [model, device] = await Promise.allSettled([
      prepareBlockModelIcon(store, block, definition),
      opening
    ])
    if (model.status === 'rejected') throw model.reason
    if (device.status === 'rejected') throw device.reason
    const prepared = model.value,
      renderer = device.value
    if (!renderer || generation !== request || !prepared.buffers.indices.length) return null
    const { canvas, pass, pack } = renderer
    const edge = Math.max(1, Math.round(size * Math.min(2, window.devicePixelRatio || 1)))
    if (canvas.width !== edge || canvas.height !== edge) canvas.width = canvas.height = edge
    pass.draw(pack(prepared))
    return canvasDataUrl(canvas)
  }
  function clear() {
    generation++
    state?.pass.dispose()
    state = null
  }
  return {
    render(block: StudioBlock, definition: BlockModelDefinition, size: number) {
      const request = generation
      pending = pending
        .catch(() => null)
        .then(() => (request === generation ? draw(block, definition, size, request) : null))
      return pending
    },
    clear
  }
}
