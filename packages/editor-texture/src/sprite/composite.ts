import type { PixelRect } from '../pixelRegion'
import { blendPixel, type BlendMode } from './packedColor'
import { celKey, type Layer, type Sprite } from './sprite'
import { clipRect, TILE_PIXELS, TILE_SHIFT, TILE_SIZE, type Tile } from './tiledImage'

// 2 KiB L1-resident lookup table holding the exact IEEE-754 `a / 255`, so kernels
// keep `blendPixel`'s operation order and match it bit for bit.
const INV_255 = new Float64Array(256)
for (let a = 0; a < 256; a++) INV_255[a] = a / 255

const LOCAL_TILE_SHIFT = TILE_SHIFT
const LOCAL_TILE_SIZE = TILE_SIZE
const LOCAL_TILE_PIXELS = TILE_PIXELS

const IDENTITY_ALPHA = makeAlphaLut(255)

// Reusable 4 KiB L1-resident tile buffer for tile-outer, layer-inner compositing.
const SCRATCH_TILE = new Uint32Array(LOCAL_TILE_PIXELS)

type PreparedLayer = {
  tiles: readonly (Tile | null)[]
  columns: number
  /** Source alpha scaled by the layer's opacity. */
  alphaLut: Uint8Array
  kernel: TileKernel
  /** `kernel` for a destination tile without any transparency. */
  opaqueKernel: TileKernel
}

function makeAlphaLut(opacity: number): Uint8Array {
  const lut = new Uint8Array(256)
  for (let a = 0; a < 256; a++) lut[a] = ((a * opacity) / 255 + 0.5) | 0
  return lut
}

export type CompositeOptions = {
  /** Region to composite; defaults to the whole sprite. */
  rect?: PixelRect
  /** A `rect.width`×`rect.height` buffer to reuse. */
  out?: Uint32Array
  /** Draw hidden layers too, e.g. to export one layer set as a whole. */
  includeHidden?: boolean
  /** Draw reference layers. Off for saving, export, thumbnails and previews. */
  includeReference?: boolean
}

/**
 * The one way a frame becomes pixels. Saving, export, thumbnails, the 3D
 * preview and the 2D fallback renderer all call this, so they cannot drift
 * apart; the GPU renderer is checked against it.
 */
export function compositeFrame(
  sprite: Sprite,
  frameId: string,
  options: CompositeOptions = {}
): Uint32Array {
  const layers = sprite.layers.filter(
    layer =>
      (options.includeHidden || layer.visible) &&
      (options.includeReference || layer.kind !== 'reference')
  )
  return compositeLayers(sprite, frameId, layers, options.rect, options.out)
}

/** Composite `layers` (bottom to top) in `frameId` with their opacity and blend mode. */
export function compositeLayers(
  sprite: Sprite,
  frameId: string,
  layers: readonly Layer[],
  rect: PixelRect = { x: 0, y: 0, width: sprite.width, height: sprite.height },
  out: Uint32Array = new Uint32Array(rect.width * rect.height)
): Uint32Array {
  if (out.length < rect.width * rect.height) throw new RangeError('Output buffer is too small')
  const clip = clipRect(rect, sprite.width, sprite.height)
  if (!clip) {
    out.fill(0)
    return out
  }

  // A dab or hover would otherwise blend 1024 pixels per touched tile and
  // build a 256-entry opacity table per layer. Keep the single-layer rule
  // for hidden RGB under zero alpha (important when exporting a TGA).
  if (rect.width * rect.height <= 64) {
    out.fill(0, 0, rect.width * rect.height)
    let count = 0
    for (const layer of layers) {
      if (layer.opacity <= 0) continue
      const image = sprite.cels.get(celKey(layer.id, frameId))?.image
      if (!image) continue
      count++
      for (let y = clip.y; y < clip.y + clip.height; y++) {
        let index = (y - rect.y) * rect.width + clip.x - rect.x
        for (let x = clip.x; x < clip.x + clip.width; x++, index++) {
          const pixel = image.get(x, y)
          const dst = out[index]!
          out[index] =
            count === 1 && layer.opacity === 255
              ? pixel
              : blendPixel(dst >>> 24 ? dst : 0, pixel, layer.opacity, layer.blend)
        }
      }
    }
    return out
  }

  const prepared: PreparedLayer[] = []
  for (let i = 0; i < layers.length; i++) {
    const layer = layers[i]!
    const opacity = layer.opacity
    if (opacity <= 0) continue
    const cel = sprite.cels.get(celKey(layer.id, frameId))
    if (!cel) continue
    const { tiles, columns } = cel.image
    prepared.push({
      tiles,
      columns,
      alphaLut: opacity === 255 ? IDENTITY_ALPHA : makeAlphaLut(opacity),
      kernel: TILE_KERNELS[layer.blend],
      opaqueKernel: OPAQUE_TILE_KERNELS[layer.blend] ?? TILE_KERNELS[layer.blend]
    })
  }

  const layerCount = prepared.length
  if (layerCount === 0) {
    out.fill(0)
    return out
  }

  const areaRight = clip.x + clip.width
  const areaBottom = clip.y + clip.height
  const rectX = rect.x
  const rectY = rect.y
  const outStride = rect.width
  const rowStart = clip.y >> LOCAL_TILE_SHIFT
  const rowEnd = (areaBottom - 1) >> LOCAL_TILE_SHIFT
  const colStart = clip.x >> LOCAL_TILE_SHIFT
  const colEnd = (areaRight - 1) >> LOCAL_TILE_SHIFT
  const coversWholeOut =
    clip.x === rectX && clip.y === rectY && clip.width === rect.width && clip.height === rect.height

  if (!coversWholeOut) out.fill(0)

  if (layerCount === 1) {
    const layer = prepared[0]!
    const { tiles, columns, alphaLut } = layer
    for (let row = rowStart; row <= rowEnd; row++) {
      const y0 = row << LOCAL_TILE_SHIFT
      const top = clip.y > y0 ? clip.y : y0
      const bottom = areaBottom < y0 + LOCAL_TILE_SIZE ? areaBottom : y0 + LOCAL_TILE_SIZE
      const rowOffset = row * columns
      const height = bottom - top
      for (let column = colStart; column <= colEnd; column++) {
        const tile = tiles[rowOffset + column]
        const x0 = column << LOCAL_TILE_SHIFT
        const left = clip.x > x0 ? clip.x : x0
        const right = areaRight < x0 + LOCAL_TILE_SIZE ? areaRight : x0 + LOCAL_TILE_SIZE
        const width = right - left
        const outStart = (top - rectY) * outStride + left - rectX
        if (!tile) {
          clearRect(out, outStride, outStart, width, height)
          continue
        }
        writeTileEmpty(
          out,
          outStride,
          outStart,
          tile,
          ((top - y0) << LOCAL_TILE_SHIFT) + left - x0,
          width,
          height,
          alphaLut,
          true
        )
      }
    }
    return out
  }

  // Multi-layer tile-outer, layer-inner loop: each 32×32 tile (4 KiB) stays
  // resident in L1 cache across all layers and is written to `out` once. Tiles
  // the region cuts are composited whole too and written in part.
  const scratch = SCRATCH_TILE
  for (let row = rowStart; row <= rowEnd; row++) {
    const y0 = row << LOCAL_TILE_SHIFT
    const top = clip.y > y0 ? clip.y : y0
    const bottom = areaBottom < y0 + LOCAL_TILE_SIZE ? areaBottom : y0 + LOCAL_TILE_SIZE
    const height = bottom - top
    const tileYOffset = (top - y0) << LOCAL_TILE_SHIFT
    for (let column = colStart; column <= colEnd; column++) {
      const x0 = column << LOCAL_TILE_SHIFT
      const left = clip.x > x0 ? clip.x : x0
      const right = areaRight < x0 + LOCAL_TILE_SIZE ? areaRight : x0 + LOCAL_TILE_SIZE
      const width = right - left
      const outStart = (top - rectY) * outStride + left - rectX

      let hasPixels = false
      let opaque = false
      for (let l = 0; l < layerCount; l++) {
        const layer = prepared[l]!
        const tile = layer.tiles[row * layer.columns + column]
        if (!tile) continue
        if (hasPixels) {
          const kernel = opaque ? layer.opaqueKernel : layer.kernel
          kernel(scratch, tile, layer.alphaLut)
          continue
        }
        writeTileEmpty(
          scratch,
          LOCAL_TILE_SIZE,
          0,
          tile,
          0,
          LOCAL_TILE_SIZE,
          LOCAL_TILE_SIZE,
          layer.alphaLut
        )
        hasPixels = true
        // Nothing drawn over an opaque tile makes it transparent again.
        opaque = isOpaque(scratch)
      }
      if (!hasPixels) {
        clearRect(out, outStride, outStart, width, height)
        continue
      }
      const tileStart = tileYOffset + left - x0
      for (let y = 0; y < height; y++) {
        const to = outStart + y * outStride
        const from = tileStart + (y << LOCAL_TILE_SHIFT)
        for (let x = 0; x < width; x++) out[to + x] = scratch[from + x]!
      }
    }
  }
  return out
}

function clearRect(
  out: Uint32Array,
  outStride: number,
  outStart: number,
  width: number,
  height: number
): void {
  if (width === outStride) {
    out.fill(0, outStart, outStart + width * height)
    return
  }
  for (let y = 0; y < height; y++) {
    const to = outStart + y * outStride
    out.fill(0, to, to + width)
  }
}

function isOpaque(tile: Uint32Array): boolean {
  for (let i = 0; i < LOCAL_TILE_PIXELS; i++) if (tile[i]! >>> 24 !== 255) return false
  return true
}

/**
 * Composite `srcTile` over `dstTile` in place. Kernels skip empty pixels four at
 * a time and otherwise do not branch: alpha varies from pixel to pixel at the
 * edges of a drawing, and mispredicted branches cost more than the arithmetic.
 * Transparent pixels come out right without one: a transparent source leaves the
 * destination's bytes, and 0 / 0 converts to 0 where both are transparent.
 */
type TileKernel = (dstTile: Uint32Array, srcTile: Uint32Array, alphaLut: Uint8Array) => void

function writeTileEmpty(
  out: Uint32Array,
  outStride: number,
  outStart: number,
  tile: Uint32Array,
  tileStart: number,
  width: number,
  height: number,
  alphaLut: Uint8Array,
  preserveTransparentColor = false
): void {
  if (alphaLut === IDENTITY_ALPHA) {
    for (let y = 0; y < height; y++) {
      const to = outStart + y * outStride
      const from = tileStart + (y << LOCAL_TILE_SHIFT)
      for (let x = 0; x < width; x++) {
        const src = tile[from + x]!
        out[to + x] = preserveTransparentColor || src >>> 24 !== 0 ? src : 0
      }
    }
    return
  }
  for (let y = 0; y < height; y++) {
    const to = outStart + y * outStride
    const from = tileStart + (y << LOCAL_TILE_SHIFT)
    for (let x = 0; x < width; x++) {
      const src = tile[from + x]!
      const srcAlpha = alphaLut[src >>> 24]!
      out[to + x] = srcAlpha !== 0 ? ((srcAlpha << 24) | (src & 0xffffff)) >>> 0 : 0
    }
  }
}

function normalTile(dstTile: Uint32Array, srcTile: Uint32Array, alphaLut: Uint8Array): void {
  const inv255 = INV_255
  for (let quad = 0; quad < LOCAL_TILE_PIXELS; quad += 4) {
    if ((srcTile[quad]! | srcTile[quad + 1]! | srcTile[quad + 2]! | srcTile[quad + 3]!) === 0)
      continue
    for (let i = quad; i < quad + 4; i++) {
      const src = srcTile[i]!
      const srcAlpha = alphaLut[src >>> 24]!
      const dst = dstTile[i]!
      const sa = inv255[srcAlpha]!
      const da = inv255[dst >>> 24]!
      const rest = 1 - sa
      const outA = sa + da * rest
      const weight = 1 / outA
      const r = (((src & 0xff) * sa + (dst & 0xff) * da * rest) * weight + 0.5) | 0
      const g = ((((src >>> 8) & 0xff) * sa + ((dst >>> 8) & 0xff) * da * rest) * weight + 0.5) | 0
      const b =
        ((((src >>> 16) & 0xff) * sa + ((dst >>> 16) & 0xff) * da * rest) * weight + 0.5) | 0
      const a = (outA * 255 + 0.5) | 0
      dstTile[i] = (a << 24) | (b << 16) | (g << 8) | r
    }
  }
}

function multiplyTile(dstTile: Uint32Array, srcTile: Uint32Array, alphaLut: Uint8Array): void {
  const inv255 = INV_255
  for (let quad = 0; quad < LOCAL_TILE_PIXELS; quad += 4) {
    if ((srcTile[quad]! | srcTile[quad + 1]! | srcTile[quad + 2]! | srcTile[quad + 3]!) === 0)
      continue
    for (let i = quad; i < quad + 4; i++) {
      const src = srcTile[i]!
      const srcAlpha = alphaLut[src >>> 24]!
      const dst = dstTile[i]!
      const sa = inv255[srcAlpha]!
      const da = inv255[dst >>> 24]!
      const rest = 1 - sa
      const outA = sa + da * rest
      const weight = 1 / outA
      const invDa = 1 - da
      const sr0 = src & 0xff
      const sg0 = (src >>> 8) & 0xff
      const sb0 = (src >>> 16) & 0xff
      const br = dst & 0xff
      const bg = (dst >>> 8) & 0xff
      const bb = (dst >>> 16) & 0xff
      const sr = invDa * sr0 + da * ((br * sr0) / 255)
      const sg = invDa * sg0 + da * ((bg * sg0) / 255)
      const sb = invDa * sb0 + da * ((bb * sb0) / 255)
      const r = ((sr * sa + br * da * rest) * weight + 0.5) | 0
      const g = ((sg * sa + bg * da * rest) * weight + 0.5) | 0
      const b = ((sb * sa + bb * da * rest) * weight + 0.5) | 0
      const a = (outA * 255 + 0.5) | 0
      dstTile[i] = (a << 24) | (b << 16) | (g << 8) | r
    }
  }
}

function separableTile(blendChannel: (b: number, s: number) => number): TileKernel {
  return (dstTile, srcTile, alphaLut) => {
    const inv255 = INV_255
    for (let quad = 0; quad < LOCAL_TILE_PIXELS; quad += 4) {
      if ((srcTile[quad]! | srcTile[quad + 1]! | srcTile[quad + 2]! | srcTile[quad + 3]!) === 0)
        continue
      for (let i = quad; i < quad + 4; i++) {
        const src = srcTile[i]!
        const srcAlpha = alphaLut[src >>> 24]!
        const dst = dstTile[i]!
        const sa = inv255[srcAlpha]!
        const da = inv255[dst >>> 24]!
        const rest = 1 - sa
        const outA = sa + da * rest
        const weight = 1 / outA
        const invDa = 1 - da
        const sr0 = src & 0xff
        const sg0 = (src >>> 8) & 0xff
        const sb0 = (src >>> 16) & 0xff
        const br = dst & 0xff
        const bg = (dst >>> 8) & 0xff
        const bb = (dst >>> 16) & 0xff
        const sr = invDa * sr0 + da * blendChannel(br, sr0)
        const sg = invDa * sg0 + da * blendChannel(bg, sg0)
        const sb = invDa * sb0 + da * blendChannel(bb, sb0)
        const r = ((sr * sa + br * da * rest) * weight + 0.5) | 0
        const g = ((sg * sa + bg * da * rest) * weight + 0.5) | 0
        const b = ((sb * sa + bb * da * rest) * weight + 0.5) | 0
        const a = (outA * 255 + 0.5) | 0
        dstTile[i] = (a << 24) | (b << 16) | (g << 8) | r
      }
    }
  }
}

// Over an opaque destination each channel is an exact integer over 255 (normal)
// or 255² (multiply). Both are odd, so a channel is never halfway between two
// bytes and always rounds to the byte `blendPixel`'s floating point gives.
const OPAQUE = 0xff000000
const EVEN_CHANNELS = 0xff00ff
const EVEN_HALVES = 0x800080
const INV_255_SQUARED = 1 / 65025

function normalOpaqueTile(dstTile: Uint32Array, srcTile: Uint32Array, alphaLut: Uint8Array): void {
  for (let quad = 0; quad < LOCAL_TILE_PIXELS; quad += 4) {
    if ((srcTile[quad]! | srcTile[quad + 1]! | srcTile[quad + 2]! | srcTile[quad + 3]!) === 0)
      continue
    for (let i = quad; i < quad + 4; i++) {
      const src = srcTile[i]!
      const srcAlpha = alphaLut[src >>> 24]!
      const dst = dstTile[i]!
      const rest = 255 - srcAlpha
      // Red and blue share a word: with the 128 for rounding, each sum stays below
      // 2¹⁶, where `(x + (x >> 8)) >> 8` is an exact division by 255.
      const rb =
        (Math.imul(src & EVEN_CHANNELS, srcAlpha) +
          Math.imul(dst & EVEN_CHANNELS, rest) +
          EVEN_HALVES) |
        0
      const g = Math.imul((src >>> 8) & 0xff, srcAlpha) + Math.imul((dst >>> 8) & 0xff, rest) + 128
      dstTile[i] =
        OPAQUE |
        (((rb + ((rb >>> 8) & EVEN_CHANNELS)) >>> 8) & EVEN_CHANNELS) |
        ((g + (g >>> 8)) & 0xff00)
    }
  }
}

function multiplyOpaqueTile(
  dstTile: Uint32Array,
  srcTile: Uint32Array,
  alphaLut: Uint8Array
): void {
  for (let quad = 0; quad < LOCAL_TILE_PIXELS; quad += 4) {
    if ((srcTile[quad]! | srcTile[quad + 1]! | srcTile[quad + 2]! | srcTile[quad + 3]!) === 0)
      continue
    for (let i = quad; i < quad + 4; i++) {
      const src = srcTile[i]!
      const srcAlpha = alphaLut[src >>> 24]!
      const dst = dstTile[i]!
      const white = Math.imul(255 - srcAlpha, 255)
      const r =
        (Math.imul(dst & 0xff, Math.imul(src & 0xff, srcAlpha) + white) * INV_255_SQUARED + 0.5) | 0
      const g =
        (Math.imul((dst >>> 8) & 0xff, Math.imul((src >>> 8) & 0xff, srcAlpha) + white) *
          INV_255_SQUARED +
          0.5) |
        0
      const b =
        (Math.imul((dst >>> 16) & 0xff, Math.imul((src >>> 16) & 0xff, srcAlpha) + white) *
          INV_255_SQUARED +
          0.5) |
        0
      dstTile[i] = OPAQUE | (b << 16) | (g << 8) | r
    }
  }
}

const blendScreen = (b: number, s: number) => b + s - (b * s) / 255
const blendOverlay = (b: number, s: number) =>
  b <= 127.5 ? (2 * b * s) / 255 : 255 - (2 * (255 - b) * (255 - s)) / 255
const blendDarken = (b: number, s: number) => (b < s ? b : s)
const blendLighten = (b: number, s: number) => (b > s ? b : s)
const blendAdd = (b: number, s: number) => (b + s > 255 ? 255 : b + s)
const blendDifference = (b: number, s: number) => (b > s ? b - s : s - b)

const TILE_KERNELS: Record<BlendMode, TileKernel> = {
  normal: normalTile,
  multiply: multiplyTile,
  screen: separableTile(blendScreen),
  overlay: separableTile(blendOverlay),
  darken: separableTile(blendDarken),
  lighten: separableTile(blendLighten),
  add: separableTile(blendAdd),
  difference: separableTile(blendDifference)
}

const OPAQUE_TILE_KERNELS: Partial<Record<BlendMode, TileKernel>> = {
  normal: normalOpaqueTile,
  multiply: multiplyOpaqueTile
}

/** A composited frame as RGBA bytes, for codecs and `ImageData`. */
export function frameToRgba(
  sprite: Sprite,
  frameId: string,
  options: CompositeOptions = {}
): Uint8ClampedArray {
  const pixels = compositeFrame(sprite, frameId, options)
  return new Uint8ClampedArray(pixels.buffer, pixels.byteOffset, pixels.byteLength)
}
