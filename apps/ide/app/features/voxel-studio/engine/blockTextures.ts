import type { VanillaVersion, WorldBlockLibrary } from '@salplabs/ide-runtime/protocol'
import {
  MISSING_BLOCK_TEXTURE,
  UNDECODED_BLOCK_TEXTURE,
  requestBlockTextures,
  vanillaQueries,
  type BlockTextureBatch,
  type BlockTextureTiles,
  type RequestBlockTextures
} from '@salplabs/ide-runtime/browser'
import { faceTextureFor, texturePathFor, type TextureTurn } from '~/features/shared/worldBlocks'
import type { Face, StudioBlock } from './studioTypes'
import { resolveBlockModel } from './blockModels'
import { loadVanillaModelCatalog } from '~/features/shared/vanillaModelCatalog'
import { layeredFiles, previewRelease } from '~/shared/preview/layeredFiles'
import { missingTexture, type MissingAsset } from '~/shared/preview/missingAssets'
import { decodeImageBytes } from '~/shared/image/imageCodec'

/** Edge of every block texture tile, matching the renderer's texture array layers. */
export const BLOCK_TEXTURE_TILE = 64

/** Biome colors applied to grayscale vanilla textures (plains defaults). */
export type TintKind = 'none' | 'grass' | 'foliage' | 'birch' | 'spruce' | 'water'

export const TINT_KINDS: readonly TintKind[] = [
  'none',
  'grass',
  'foliage',
  'birch',
  'spruce',
  'water'
]

export const TINT_COLORS: Record<TintKind, readonly [number, number, number]> = {
  none: [1, 1, 1],
  grass: [0x91 / 255, 0xbd / 255, 0x59 / 255],
  foliage: [0x77 / 255, 0xab / 255, 0x2f / 255],
  birch: [0x80 / 255, 0xa7 / 255, 0x55 / 255],
  spruce: [0x61 / 255, 0x99 / 255, 0x61 / 255],
  water: [0x44 / 255, 0xaf / 255, 0xf5 / 255]
}

/** Classify a resolved texture path. Carried (inventory) textures are pre-colored. */
export function tintForTexture(path: string): TintKind {
  const name = path.split('/').pop()?.toLowerCase() ?? ''
  if (!name || name.includes('carried')) return 'none'
  if (/^water_(still|flow)_grey/.test(name)) return 'water'
  if (/^leaves_birch/.test(name)) return 'birch'
  if (/^leaves_spruce/.test(name)) return 'spruce'
  if (/^(leaves_(oak|jungle|acacia|big_oak)|mangrove_leaves|vine$|waterlily$)/.test(name))
    return 'foliage'
  if (
    /^(grass_top|tallgrass|fern|double_plant_(grass|fern)_(top|bottom)|reeds|sugar_cane)/.test(name)
  )
    return 'grass'
  return 'none'
}

/**
 * The tint a texture keeps a mask for in its alpha: vanilla's grass side is
 * opaque, and alpha marks the grass over the dirt.
 */
export function maskedTintForFile(file: string): TintKind {
  return /(?:^|\/)grass_side\.tga$/i.test(file) ? 'grass' : 'none'
}

/** Opaque texels with `tint` applied as far as each one's alpha says. */
export function tintMaskedTexels(pixels: Uint8Array, tint: TintKind): Uint8Array {
  const color = TINT_COLORS[tint]
  const out = new Uint8Array(pixels.length)
  for (let at = 0; at < pixels.length; at += 4) {
    const mask = pixels[at + 3]! / 255
    for (let channel = 0; channel < 3; channel++)
      out[at + channel] = Math.round(pixels[at + channel]! * (1 - mask + color[channel]! * mask))
    out[at + 3] = 255
  }
  return out
}

/** Square RGBA texels, top row first. */
export type BlockTexels = { pixels: Uint8Array; size: number }

export type LoadedBlockTexture = BlockTexels & {
  /** Answer path without its image extension. */
  path: string
  /** Atlas identity: the path plus any turn applied to the texels. */
  key: string
  tint: TintKind
  /** Average opaque color after tinting, as 0xRRGGBB. */
  color: number
  /** The tint its alpha masks (`maskedTintForFile`); `image` has it applied. */
  maskedTint: TintKind
  /** The texels on a canvas, created on first use (icons). */
  readonly image: HTMLCanvasElement
}

export type BlockTextureContext = {
  vanillaVersion?: VanillaVersion
  /**
   * Tiles for a batch of texture references, resolved by the layered index
   * (buffer → project → vanilla) and decoded by the service. Without it,
   * the release answers alone.
   */
  requestBlockTextures?: RequestBlockTextures
  /**
   * Layered reads (buffer → project → vanilla), for the images the service
   * leaves to the client: formats it does not decode (JPEG, WebP).
   */
  readBytes?: (path: string) => Promise<Uint8Array>
}

export type BlockTextureStore = ReturnType<typeof createBlockTextureStore>

const IMAGE_EXTENSION = /\.(?:png|tga|jpe?g|webp)$/i

function tintColor(rgb: number, tint: TintKind): number {
  if (tint === 'none') return rgb
  const [r, g, b] = TINT_COLORS[tint]
  return (
    (Math.round(((rgb >> 16) & 0xff) * r) << 16) |
    (Math.round(((rgb >> 8) & 0xff) * g) << 8) |
    Math.round((rgb & 0xff) * b)
  )
}

function texelCanvas(pixels: Uint8Array, size: number): HTMLCanvasElement {
  const canvas = document.createElement('canvas')
  canvas.width = size
  canvas.height = size
  const context = canvas.getContext('2d')
  if (context) {
    const image = context.createImageData(size, size)
    image.data.set(pixels)
    context.putImageData(image, 0, 0)
  }
  return canvas
}

function blockTexture(
  pixels: Uint8Array,
  size: number,
  path: string,
  key: string,
  tint: TintKind,
  color: number,
  maskedTint: TintKind
): LoadedBlockTexture {
  let image: HTMLCanvasElement | null = null
  return {
    pixels,
    size,
    path,
    key,
    tint,
    color,
    maskedTint,
    get image() {
      return (image ??= texelCanvas(
        maskedTint === 'none' ? pixels : tintMaskedTexels(pixels, maskedTint),
        size
      ))
    }
  }
}

/** Texels turned clockwise by quarter turns, as a canvas rotation draws them. */
export function turnTexels(pixels: Uint8Array, size: number, turn: TextureTurn): Uint8Array {
  if (!turn) return pixels
  const out = new Uint8Array(pixels.length)
  const last = size - 1
  let target = 0
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++, target += 4) {
      const sx = turn === 1 ? y : turn === 2 ? last - x : last - y
      const sy = turn === 1 ? last - x : turn === 2 ? last - y : x
      const source = (sy * size + sx) * 4
      out[target] = pixels[source]!
      out[target + 1] = pixels[source + 1]!
      out[target + 2] = pixels[source + 2]!
      out[target + 3] = pixels[source + 3]!
    }
  }
  return out
}

const NEUTRAL_COLOR = 0x808080

/**
 * Nearest-neighbour fill of one tile from decoded RGBA, sampled at texel
 * centers like the service's decoder: a frame takes the top square, a sheet
 * the whole image. Returns the average opaque color.
 */
function fillTile(
  source: Uint8ClampedArray | Uint8Array,
  width: number,
  height: number,
  sheet: boolean,
  size: number,
  out: Uint8Array
): number {
  const sourceWidth = sheet ? width : Math.min(width, height)
  const sourceHeight = sheet ? height : sourceWidth
  let red = 0
  let green = 0
  let blue = 0
  let opaque = 0
  for (let y = 0; y < sourceHeight; y++) {
    for (let at = y * width * 4, end = at + sourceWidth * 4; at < end; at += 4) {
      if (source[at + 3]! < 128) continue
      red += source[at]!
      green += source[at + 1]!
      blue += source[at + 2]!
      opaque++
    }
  }
  let target = 0
  for (let y = 0; y < size; y++) {
    const row = Math.floor(((2 * y + 1) * sourceHeight) / (2 * size)) * width
    for (let x = 0; x < size; x++, target += 4) {
      const at = (row + Math.floor(((2 * x + 1) * sourceWidth) / (2 * size))) * 4
      out[target] = source[at]!
      out[target + 1] = source[at + 1]!
      out[target + 2] = source[at + 2]!
      out[target + 3] = source[at + 3]!
    }
  }
  if (!opaque) return NEUTRAL_COLOR
  const average = (sum: number) => Math.round(sum / opaque)
  return (average(red) << 16) | (average(green) << 8) | average(blue)
}

const missing = (path: string) =>
  Promise.reject(Object.assign(new Error(`Missing file ${path}`), { code: 'not-found' }))

/**
 * Decode the tiles the service left to the client in place (browser image
 * decoding covers JPEG and WebP); a tile that cannot be read or decoded
 * becomes missing.
 */
async function decodeOnClient(
  context: BlockTextureContext | null,
  tiles: BlockTextureTiles,
  frames: number
): Promise<void> {
  const pending: number[] = []
  for (let tile = 0; tile < tiles.colors.length; tile++)
    if (tiles.colors[tile] === UNDECODED_BLOCK_TEXTURE) pending.push(tile)
  if (!pending.length) return
  const sheets = new Set<number>()
  for (let index = frames; index < tiles.indices.length; index++) sheets.add(tiles.indices[index]!)
  const reader = layeredFiles({ readBytes: context?.readBytes ?? missing })
  const tileBytes = tiles.tile * tiles.tile * 4
  await Promise.all(
    pending.map(async tile => {
      const file = tiles.files[tile]!
      try {
        const image = await decodeImageBytes(file, await reader.readBytes!(file))
        tiles.colors[tile] = fillTile(
          image.data,
          image.width,
          image.height,
          sheets.has(tile),
          tiles.tile,
          tiles.pixels.subarray(tile * tileBytes, (tile + 1) * tileBytes)
        )
      } catch {
        tiles.colors[tile] = MISSING_BLOCK_TEXTURE
      }
    })
  )
}

/** The release's own tiles, for contexts without a project index. */
async function releaseTiles(
  context: BlockTextureContext | null,
  batch: BlockTextureBatch
): Promise<BlockTextureTiles | null> {
  const release = context?.vanillaVersion ?? (await previewRelease())
  return release ? requestBlockTextures(vanillaQueries, { ...batch, vanilla: release }) : null
}

/** Current identifiers whose vanilla blocks.json entry still uses the old name. */
const LEGACY_TEXTURE_NAMES: Record<string, string> = {
  'minecraft:grass_block': 'minecraft:grass',
  'minecraft:dirt_path': 'minecraft:grass_path'
}

const blockDefinition = (library: WorldBlockLibrary, { name }: StudioBlock) =>
  library.blocks[name] ?? library.blocks[LEGACY_TEXTURE_NAMES[name] ?? '']

type Waiter = {
  resolve: (texture: LoadedBlockTexture | null) => void
  reject: (cause: unknown) => void
}

type Batch = { frames: string[]; sheets: string[]; waiters: Waiter[]; sheetWaiters: Waiter[] }

/**
 * Resolves block faces to texels. Every face and model sheet a frame asks
 * for joins one batch, which the service resolves (buffer → project →
 * vanilla), reads and decodes into tiles in a single request; faces no
 * layer provides resolve to null and draw as placeholders. A failed request
 * rejects and is forgotten, so the next ask retries it.
 */
export function createBlockTextureStore(options: {
  context: () => BlockTextureContext | null
  library: () => WorldBlockLibrary | null
  /** Resolves once the block library has loaded (or failed). */
  libraryReady: () => Promise<void> | null
}) {
  const cache = new Map<string, Promise<LoadedBlockTexture | null>>()
  let disposed = false
  let generation = 0
  let batch: Batch | null = null

  function request(reference: string, sheet: boolean): Promise<LoadedBlockTexture | null> {
    return new Promise((resolve, reject) => {
      if (!batch) {
        batch = { frames: [], sheets: [], waiters: [], sheetWaiters: [] }
        queueMicrotask(flush)
      }
      if (sheet) {
        batch.sheets.push(reference)
        batch.sheetWaiters.push({ resolve, reject })
      } else {
        batch.frames.push(reference)
        batch.waiters.push({ resolve, reject })
      }
    })
  }

  async function flush() {
    const current = batch!
    batch = null
    const requested = generation
    const waiters = current.waiters.concat(current.sheetWaiters)
    const context = options.context()
    let tiles: BlockTextureTiles | null
    try {
      const frames = { frames: current.frames, sheets: current.sheets, tile: BLOCK_TEXTURE_TILE }
      tiles = context?.requestBlockTextures
        ? await context.requestBlockTextures(frames)
        : await releaseTiles(context, frames)
    } catch (cause) {
      for (const waiter of waiters) waiter.reject(cause)
      return
    }
    if (tiles) await decodeOnClient(context, tiles, current.frames.length)
    if (!tiles || disposed || requested !== generation) {
      for (const waiter of waiters) waiter.resolve(null)
      return
    }
    // References naming one image share its tile and its texture object.
    const textures: Array<LoadedBlockTexture | undefined> = []
    const tileBytes = tiles.tile * tiles.tile * 4
    for (let index = 0; index < waiters.length; index++) {
      const tile = tiles.indices[index]
      if (
        tile === undefined ||
        tile === MISSING_BLOCK_TEXTURE ||
        tiles.colors[tile] === MISSING_BLOCK_TEXTURE
      ) {
        waiters[index]!.resolve(null)
        continue
      }
      let texture = textures[tile]
      if (!texture) {
        const path = tiles.files[tile]!.replace(IMAGE_EXTENSION, '')
        const tint = tintForTexture(path)
        texture = textures[tile] = blockTexture(
          tiles.pixels.subarray(tile * tileBytes, (tile + 1) * tileBytes),
          tiles.tile,
          path,
          index < current.frames.length ? path : `model:${path}`,
          tint,
          tintColor(tiles.colors[tile]!, tint),
          maskedTintForFile(tiles.files[tile]!)
        )
      }
      waiters[index]!.resolve(texture)
    }
  }

  /** Remember `loading` under `key`, forgetting it if it fails so it retries. */
  function remember(
    key: string,
    loading: Promise<LoadedBlockTexture | null>
  ): Promise<LoadedBlockTexture | null> {
    cache.set(key, loading)
    loading.catch(() => {
      if (cache.get(key) === loading) cache.delete(key)
    })
    return loading
  }

  /** What keeps a face from being drawn: its block or its texture, or nothing if it names none. */
  function missing(block: StudioBlock, face: Face): MissingAsset | null {
    const library = options.library()
    if (!library) return null
    const definition = blockDefinition(library, block)
    if (!definition || block.name.startsWith('minecraft:'))
      return { kind: 'block', name: block.name }
    const name = texturePath(block, face) ?? faceTextureFor(definition, face, block)?.alias
    return name ? missingTexture(name) : null
  }

  /** Texture path for a block face and how far the block's rotation turns it. */
  function faceTexture(block: StudioBlock, face: Face): { path: string; turn: TextureTurn } | null {
    const library = options.library()
    if (!library) return null
    const texture = faceTextureFor(blockDefinition(library, block), face, block)
    const path = texture ? texturePathFor(library, texture.alias, block) : null
    return path
      ? { path: path.replace(/^\/+/, '').replace(IMAGE_EXTENSION, ''), turn: texture!.turn }
      : null
  }

  function texturePath(block: StudioBlock, face: Face): string | null {
    return faceTexture(block, face)?.path ?? null
  }

  /** The texture reference a model material names (`textures/blocks/stone`). */
  function modelTexturePath(texture: string): string | null {
    const library = options.library()
    const resolved = library
      ? texturePathFor(library, texture)
      : texture.includes('/')
        ? texture
        : null
    return resolved ? resolved.replace(/^\/+/, '').replace(IMAGE_EXTENSION, '') : null
  }

  /** Model UVs address the entire sheet, including rectangular entity-style textures. */
  async function loadModel(
    texture: string,
    firstAnimationFrame = false
  ): Promise<LoadedBlockTexture | null> {
    if (disposed) return null
    if (!options.library()) await options.libraryReady()
    const path = modelTexturePath(texture)
    if (!path) return null
    const key = `model:${firstAnimationFrame ? 'frame:' : ''}${path}`
    const cached = cache.get(key)
    if (cached) return cached
    const loading = request(path, !firstAnimationFrame)
    return remember(
      key,
      firstAnimationFrame
        ? loading.then(
            loaded =>
              loaded &&
              blockTexture(
                loaded.pixels,
                loaded.size,
                loaded.path,
                `model:frame:${loaded.key}`,
                loaded.tint,
                loaded.color,
                loaded.maskedTint
              )
          )
        : loading
    )
  }

  /** Texture for one face of a block, or null when no layer has one. */
  async function load(block: StudioBlock, face: Face): Promise<LoadedBlockTexture | null> {
    if (disposed) return null
    if (!options.library()) await options.libraryReady()
    const texture = faceTexture(block, face)
    if (!texture) return null
    const { path, turn } = texture
    const loading = cache.get(path) ?? remember(path, request(path, false))
    if (!turn) return loading
    const turnedKey = `${path}@${turn}`
    return (
      cache.get(turnedKey) ??
      remember(
        turnedKey,
        loading.then(
          loaded =>
            loaded &&
            blockTexture(
              turnTexels(loaded.pixels, loaded.size, turn),
              loaded.size,
              loaded.path,
              `${loaded.key}@${turn}`,
              loaded.tint,
              loaded.color,
              loaded.maskedTint
            )
        )
      )
    )
  }

  /** Forget cached textures, e.g. after pack textures changed. */
  function clear() {
    generation++
    cache.clear()
  }

  function dispose() {
    disposed = true
    clear()
  }

  async function model(block: StudioBlock, inventory = false) {
    if (!options.library()) await options.libraryReady()
    await loadVanillaModelCatalog().catch(() => undefined)
    return disposed ? null : resolveBlockModel(block, options.library(), inventory)
  }

  return { load, loadModel, model, missing, texturePath, modelTexturePath, clear, dispose }
}

export function writeBlockTile(
  pixels: Uint8Array,
  { pixels: source, size }: BlockTexels,
  offset: number
) {
  if (size === BLOCK_TEXTURE_TILE) {
    pixels.set(source, offset)
    return
  }
  let target = offset
  for (let y = 0; y < BLOCK_TEXTURE_TILE; y++) {
    const row = (((2 * y + 1) * size) / (2 * BLOCK_TEXTURE_TILE)) | 0
    for (let x = 0; x < BLOCK_TEXTURE_TILE; x++, target += 4) {
      const at = (row * size + ((((2 * x + 1) * size) / (2 * BLOCK_TEXTURE_TILE)) | 0)) * 4
      pixels[target] = source[at]!
      pixels[target + 1] = source[at + 1]!
      pixels[target + 2] = source[at + 2]!
      pixels[target + 3] = source[at + 3]!
    }
  }
}
