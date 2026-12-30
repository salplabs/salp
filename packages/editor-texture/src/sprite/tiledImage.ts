import type { PixelRect } from '../pixelRegion'
import { pixelView, TRANSPARENT, type PackedColor } from './packedColor'

export const TILE_SHIFT = 5
export const TILE_SIZE = 1 << TILE_SHIFT
const TILE_MASK = TILE_SIZE - 1
export const TILE_PIXELS = TILE_SIZE * TILE_SIZE
export const TILE_BYTES = TILE_PIXELS * 4

export type Tile = Uint32Array

/**
 * A raster stored as 32×32 tiles of packed pixels in row-major order. A `null`
 * tile is fully transparent and costs nothing.
 *
 * Tiles are shared, never copied up front: clones, linked cels, history entries
 * and the renderer hold the same `Uint32Array`s. A tile is frozen once any of
 * them can see it; only a {@link PixelEdit} writes pixels, and only into tiles it
 * copied itself. So undo stores tile references, not pixels, and nothing has to
 * diff an image to find out what a stroke changed.
 */
export class TiledImage {
  readonly columns: number
  readonly rows: number
  private activeEdits = 0

  constructor(
    readonly width: number,
    readonly height: number,
    readonly tiles: (Tile | null)[] = new Array<Tile | null>(
      Math.ceil(width / TILE_SIZE) * Math.ceil(height / TILE_SIZE)
    ).fill(null)
  ) {
    if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1)
      throw new RangeError(`Invalid image size ${width}×${height}`)
    this.columns = Math.ceil(width / TILE_SIZE)
    this.rows = Math.ceil(height / TILE_SIZE)
    if (tiles.length !== this.columns * this.rows)
      throw new RangeError(`Expected ${this.columns * this.rows} tiles, got ${tiles.length}`)
  }

  /** Whether an uncommitted `PixelEdit` currently has live writes on this image. */
  get editing(): boolean {
    return this.activeEdits > 0
  }

  /** @internal */
  beginEdit(): void {
    this.activeEdits++
  }

  /** @internal */
  endEdit(): void {
    this.activeEdits = Math.max(0, this.activeEdits - 1)
  }

  /** Tile a `width`×`height` RGBA buffer. */
  static fromRgba(width: number, height: number, bytes: Uint8Array | Uint8ClampedArray) {
    return TiledImage.fromRgbaRegion(bytes, width, { x: 0, y: 0, width, height })
  }

  /**
   * Tile `rect` of a `sourceWidth`-wide RGBA buffer. A flipbook strip splits
   * into frames this way without an intermediate copy.
   */
  static fromRgbaRegion(
    bytes: Uint8Array | Uint8ClampedArray,
    sourceWidth: number,
    rect: PixelRect
  ): TiledImage {
    const image = new TiledImage(rect.width, rect.height)
    const source = pixelView(bytes)
    if (
      rect.x < 0 ||
      rect.y < 0 ||
      rect.x + rect.width > sourceWidth ||
      source.length < sourceWidth * (rect.y + rect.height)
    )
      throw new RangeError('Pixel buffer is smaller than the requested region')
    const rows = image.rows
    const columns = image.columns
    const tiles = image.tiles
    const rectX = rect.x
    const rectY = rect.y
    const imgWidth = image.width
    const imgHeight = image.height
    const fullColumns = imgWidth >> TILE_SHIFT
    const tailWidth = imgWidth - (fullColumns << TILE_SHIFT)
    // Stream one 32-row strip at a time so `source` is read linearly across
    // cache lines instead of striding `sourceWidth * 4` bytes per 32-pixel row.
    for (let row = 0; row < rows; row++) {
      const y0 = row << TILE_SHIFT
      const tileHeight = imgHeight - y0 < TILE_SIZE ? imgHeight - y0 : TILE_SIZE
      const rowTileOffset = row * columns
      for (let y = 0; y < tileHeight; y++) {
        const srcRowStart = (rectY + y0 + y) * sourceWidth + rectX
        const targetRow = y << TILE_SHIFT
        for (let column = 0; column < fullColumns; column++) {
          const tileIndex = rowTileOffset + column
          const start = srcRowStart + (column << TILE_SHIFT)
          let tile = tiles[tileIndex]!
          if (tile === null) {
            for (let x = 0; x < TILE_SIZE; x++) {
              const px = source[start + x]!
              if (px !== 0) {
                tile = new Uint32Array(TILE_PIXELS)
                tiles[tileIndex] = tile
                tile[targetRow + x] = px
                for (let k = x + 1; k < TILE_SIZE; k++) tile[targetRow + k] = source[start + k]!
                break
              }
            }
          } else {
            for (let x = 0; x < TILE_SIZE; x += 4) {
              tile[targetRow + x] = source[start + x]!
              tile[targetRow + x + 1] = source[start + x + 1]!
              tile[targetRow + x + 2] = source[start + x + 2]!
              tile[targetRow + x + 3] = source[start + x + 3]!
            }
          }
        }
        if (tailWidth > 0) {
          const tileIndex = rowTileOffset + fullColumns
          const start = srcRowStart + (fullColumns << TILE_SHIFT)
          let tile = tiles[tileIndex]!
          if (tile === null) {
            for (let x = 0; x < tailWidth; x++) {
              const px = source[start + x]!
              if (px !== 0) {
                tile = new Uint32Array(TILE_PIXELS)
                tiles[tileIndex] = tile
                tile[targetRow + x] = px
                for (let k = x + 1; k < tailWidth; k++) tile[targetRow + k] = source[start + k]!
                break
              }
            }
          } else {
            for (let x = 0; x < tailWidth; x++) tile[targetRow + x] = source[start + x]!
          }
        }
      }
    }
    return image
  }

  /** Same size, same tiles: free until either side is edited. */
  clone(): TiledImage {
    return new TiledImage(this.width, this.height, this.tiles.slice())
  }

  get(x: number, y: number): PackedColor {
    if (x < 0 || y < 0 || x >= this.width || y >= this.height) return TRANSPARENT
    const tile = this.tiles[(y >> TILE_SHIFT) * this.columns + (x >> TILE_SHIFT)]
    return tile ? tile[((y & TILE_MASK) << TILE_SHIFT) | (x & TILE_MASK)]! : TRANSPARENT
  }

  /** Copy `rect` (clipped to the image) into `out`, a `rect.width`-wide buffer. */
  readPixels(rect: PixelRect = this.bounds(), out = new Uint32Array(rect.width * rect.height)) {
    const clip = clipRect(rect, this.width, this.height)
    if (!clip) return out
    const tiles = this.tiles
    const columns = this.columns
    const rectX = rect.x
    const rectY = rect.y
    const outStride = rect.width
    const clipX = clip.x
    const clipY = clip.y
    const areaRight = clipX + clip.width
    const areaBottom = clipY + clip.height
    const rowStart = clipY >> TILE_SHIFT
    const rowEnd = (areaBottom - 1) >> TILE_SHIFT
    const colStart = clipX >> TILE_SHIFT
    const colEnd = (areaRight - 1) >> TILE_SHIFT
    // Stream row-by-row across each horizontal tile strip so writes to `out`
    // are strictly linear and avoid per-tile closure dispatch.
    for (let row = rowStart; row <= rowEnd; row++) {
      const y0 = row << TILE_SHIFT
      const top = clipY > y0 ? clipY : y0
      const bottom = areaBottom < y0 + TILE_SIZE ? areaBottom : y0 + TILE_SIZE
      const rowTileOffset = row * columns
      for (let y = top; y < bottom; y++) {
        const outRow = (y - rectY) * outStride - rectX
        const tileRow = (y - y0) << TILE_SHIFT
        for (let column = colStart; column <= colEnd; column++) {
          const x0 = column << TILE_SHIFT
          const left = clipX > x0 ? clipX : x0
          const right = areaRight < x0 + TILE_SIZE ? areaRight : x0 + TILE_SIZE
          const count = right - left
          const to = outRow + left
          const tile = tiles[rowTileOffset + column]
          if (tile) {
            const from = tileRow + left - x0
            if (count === TILE_SIZE) {
              for (let x = 0; x < TILE_SIZE; x += 4) {
                out[to + x] = tile[from + x]!
                out[to + x + 1] = tile[from + x + 1]!
                out[to + x + 2] = tile[from + x + 2]!
                out[to + x + 3] = tile[from + x + 3]!
              }
            } else {
              for (let x = 0; x < count; x++) out[to + x] = tile[from + x]!
            }
          } else {
            out.fill(0, to, to + count)
          }
        }
      }
    }
    return out
  }

  /** The whole image as RGBA bytes, e.g. for a codec or `ImageData`. */
  toRgba(): Uint8ClampedArray {
    const pixels = this.readPixels()
    return new Uint8ClampedArray(pixels.buffer, pixels.byteOffset, pixels.byteLength)
  }

  bounds(): PixelRect {
    return { x: 0, y: 0, width: this.width, height: this.height }
  }

  /** Pixel equality; shared tiles compare by reference. */
  equals(other: TiledImage): boolean {
    if (other.width !== this.width || other.height !== this.height) return false
    for (let index = 0; index < this.tiles.length; index++) {
      const a = this.tiles[index] ?? null
      const b = other.tiles[index] ?? null
      if (a === b) continue
      if (!sameTile(a, b)) return false
    }
    return true
  }

  /**
   * Visit each tile overlapping `rect` (already clipped to the image) with the
   * tile origin and the overlap in image coordinates.
   */
  forEachTileIn(
    rect: PixelRect,
    visit: (
      tile: Tile | null,
      x0: number,
      y0: number,
      left: number,
      top: number,
      right: number,
      bottom: number,
      index: number
    ) => void
  ): void {
    if (rect.width <= 0 || rect.height <= 0) return
    const right = rect.x + rect.width
    const bottom = rect.y + rect.height
    for (let row = rect.y >> TILE_SHIFT; row <= (bottom - 1) >> TILE_SHIFT; row++) {
      const y0 = row << TILE_SHIFT
      for (let column = rect.x >> TILE_SHIFT; column <= (right - 1) >> TILE_SHIFT; column++) {
        const x0 = column << TILE_SHIFT
        const index = row * this.columns + column
        visit(
          this.tiles[index] ?? null,
          x0,
          y0,
          Math.max(rect.x, x0),
          Math.max(rect.y, y0),
          Math.min(right, x0 + TILE_SIZE),
          Math.min(bottom, y0 + TILE_SIZE),
          index
        )
      }
    }
  }
}

/** One undoable pixel change: the tiles an edit replaced, before and after. */
export type PixelPatch = {
  readonly image: TiledImage
  readonly indices: readonly number[]
  readonly before: readonly (Tile | null)[]
  readonly after: readonly (Tile | null)[]
  /** Pixels that may differ, in image coordinates. */
  readonly bounds: PixelRect
  /** Retained bytes this patch keeps alive. */
  readonly bytes: number
}

export function applyPixelPatch(patch: PixelPatch, direction: 'undo' | 'redo'): void {
  const tiles = direction === 'undo' ? patch.before : patch.after
  for (let index = 0; index < patch.indices.length; index++)
    patch.image.tiles[patch.indices[index]!] = tiles[index] ?? null
}

/**
 * Writes pixels into a {@link TiledImage}, copying each tile on its first
 * write. The image shows every write at once, so a stroke paints live;
 * {@link finish} turns the copied tiles into a {@link PixelPatch} and
 * {@link cancel} puts the originals back.
 */
export class PixelEdit {
  /** Flat array indexed by tile index: `undefined` = untouched, `null` = originally empty, `Tile` = original tile. */
  private originals?: (Tile | null | undefined)[]
  private first: Tile | null = null
  /** Dense list of tile indices modified by this edit. */
  private readonly touched: number[] = []
  private minX = Infinity
  private minY = Infinity
  private maxX = -1
  private maxY = -1
  private done = false

  constructor(readonly image: TiledImage) {
    image.beginEdit()
  }

  get width(): number {
    return this.image.width
  }

  get height(): number {
    return this.image.height
  }

  /** Pixels written so far, or `null` before the first change. */
  get dirty(): PixelRect | null {
    if (this.maxX < 0) return null
    return {
      x: this.minX,
      y: this.minY,
      width: this.maxX - this.minX + 1,
      height: this.maxY - this.minY + 1
    }
  }

  get(x: number, y: number): PackedColor {
    return this.image.get(x, y)
  }

  /** The pixel as it was before this edit. */
  original(x: number, y: number): PackedColor {
    if (x < 0 || y < 0 || x >= this.image.width || y >= this.image.height) return TRANSPARENT
    const index = (y >> TILE_SHIFT) * this.image.columns + (x >> TILE_SHIFT)
    const saved = this.saved(index)
    const tile = saved !== undefined ? saved : this.image.tiles[index]
    return tile ? tile[((y & TILE_MASK) << TILE_SHIFT) | (x & TILE_MASK)]! : TRANSPARENT
  }

  /** Write one pixel; returns whether it changed. */
  set(x: number, y: number, color: PackedColor): boolean {
    if (x < 0 || y < 0 || x >= this.image.width || y >= this.image.height) return false
    const index = (y >> TILE_SHIFT) * this.image.columns + (x >> TILE_SHIFT)
    const offset = ((y & TILE_MASK) << TILE_SHIFT) | (x & TILE_MASK)
    const current = this.image.tiles[index]
    color >>>= 0
    if ((current ? current[offset]! : TRANSPARENT) === color) return false
    this.writable(index)[offset] = color
    this.mark(x, y)
    return true
  }

  restore(x: number, y: number): boolean {
    return this.set(x, y, this.original(x, y))
  }

  fillRect(rect: PixelRect, color: PackedColor): void {
    const clip = clipRect(rect, this.image.width, this.image.height)
    if (!clip) return
    color >>>= 0
    this.image.forEachTileIn(clip, (tile, x0, y0, left, top, right, bottom, index) => {
      if (tile === null && color === TRANSPARENT) return
      const target = this.writable(index)
      for (let y = top; y < bottom; y++) {
        const from = ((y - y0) << TILE_SHIFT) + left - x0
        target.fill(color, from, from + right - left)
      }
      this.mark(left, top)
      this.mark(right - 1, bottom - 1)
    })
  }

  /** Copy a `rect.width`-wide buffer of packed pixels into `rect`. */
  writePixels(rect: PixelRect, pixels: Uint32Array): void {
    const clip = clipRect(rect, this.image.width, this.image.height)
    if (!clip) return
    this.image.forEachTileIn(clip, (tile, x0, y0, left, top, right, bottom, index) => {
      const width = right - left
      // An empty tile stays empty, so a sparse layer keeps costing nothing.
      if (!tile) {
        let ink = false
        for (let y = top; y < bottom && !ink; y++) {
          const from = (y - rect.y) * rect.width + left - rect.x
          for (let x = 0; x < width && !ink; x++) ink = pixels[from + x] !== TRANSPARENT
        }
        if (!ink) return
      }
      const target = this.writable(index)
      for (let y = top; y < bottom; y++) {
        const from = (y - rect.y) * rect.width + left - rect.x
        const at = ((y - y0) << TILE_SHIFT) + left - x0
        for (let x = 0; x < width; x++) target[at + x] = pixels[from + x]!
      }
      this.mark(left, top)
      this.mark(right - 1, bottom - 1)
    })
  }

  /**
   * End the edit. Tiles that ended up as they started go back to the original
   * reference, and fully transparent tiles become `null`, so the patch holds
   * only real changes. Returns `null` when nothing changed.
   */
  finish(): PixelPatch | null {
    this.assertOpen()
    this.done = true
    const indices: number[] = []
    const before: (Tile | null)[] = []
    const after: (Tile | null)[] = []
    let bytes = 0
    for (let i = 0; i < this.touched.length; i++) {
      const index = this.touched[i]!
      const original = this.saved(index) ?? null
      let tile = this.image.tiles[index] ?? null
      if (tile && !hasInk(tile)) tile = null
      if (sameTile(tile, original)) {
        this.image.tiles[index] = original
        continue
      }
      this.image.tiles[index] = tile
      indices.push(index)
      before.push(original)
      after.push(tile)
      if (tile) bytes += TILE_BYTES
    }
    this.image.endEdit()
    if (!indices.length) return null
    return { image: this.image, indices, before, after, bounds: this.dirty!, bytes }
  }

  cancel(): void {
    this.assertOpen()
    this.done = true
    for (let i = 0; i < this.touched.length; i++) {
      const index = this.touched[i]!
      this.image.tiles[index] = this.saved(index) ?? null
    }
    this.image.endEdit()
  }

  // Most gestures touch only one tile. Allocate the random-access table
  // only when the stroke crosses its first tile boundary.
  private saved(index: number) {
    return this.touched[0] === index ? this.first : this.originals?.[index]
  }

  private writable(index: number): Tile {
    this.assertOpen()
    if (this.saved(index) !== undefined) return this.image.tiles[index]!
    const original = this.image.tiles[index] ?? null
    const copy = original ? original.slice() : new Uint32Array(TILE_PIXELS)
    if (!this.touched.length) this.first = original
    else {
      this.originals ??= new Array(this.image.tiles.length)
      this.originals[index] = original
    }
    this.touched.push(index)
    this.image.tiles[index] = copy
    return copy
  }

  private mark(x: number, y: number) {
    if (x < this.minX) this.minX = x
    if (x > this.maxX) this.maxX = x
    if (y < this.minY) this.minY = y
    if (y > this.maxY) this.maxY = y
  }

  private assertOpen() {
    if (this.done) throw new Error('This pixel edit has already ended')
  }
}

/** A new image of `width`×`height` holding `image` shifted by `dx`,`dy`. */
export function translateImage(
  image: TiledImage,
  width: number,
  height: number,
  dx: number,
  dy: number
): TiledImage {
  // Whole-tile shifts keep every tile, shared.
  if (dx % TILE_SIZE === 0 && dy % TILE_SIZE === 0 && width % TILE_SIZE === 0) {
    const result = new TiledImage(width, height)
    const shiftColumns = dx / TILE_SIZE
    const shiftRows = dy / TILE_SIZE
    for (let row = 0; row < image.rows; row++) {
      for (let column = 0; column < image.columns; column++) {
        const tile = image.tiles[row * image.columns + column]
        if (!tile) continue
        const targetRow = row + shiftRows
        const targetColumn = column + shiftColumns
        if (targetRow < 0 || targetColumn < 0) continue
        if (targetRow >= result.rows || targetColumn >= result.columns) continue
        // A partial source edge tile keeps only its in-image pixels, which is
        // already true: pixels outside an image are always transparent.
        result.tiles[targetRow * result.columns + targetColumn] = clipTile(
          tile,
          Math.min(TILE_SIZE, height - targetRow * TILE_SIZE)
        )
      }
    }
    return result
  }
  const result = new TiledImage(width, height)
  const source = clipRect({ x: -dx, y: -dy, width, height }, image.width, image.height)
  if (!source) return result
  const edit = new PixelEdit(result)
  edit.writePixels({ ...source, x: source.x + dx, y: source.y + dy }, image.readPixels(source))
  edit.finish()
  return result
}

/** Clear rows at and below `rows` so a tile never carries pixels outside its image. */
function clipTile(tile: Tile, rows: number): Tile | null {
  if (rows >= TILE_SIZE) return tile
  const copy = tile.slice()
  copy.fill(TRANSPARENT, rows << TILE_SHIFT)
  return hasInk(copy) ? copy : null
}

export function clipRect(rect: PixelRect, width: number, height: number): PixelRect | null {
  const x = Math.max(0, rect.x)
  const y = Math.max(0, rect.y)
  const right = Math.min(width, rect.x + rect.width)
  const bottom = Math.min(height, rect.y + rect.height)
  return right > x && bottom > y ? { x, y, width: right - x, height: bottom - y } : null
}

function hasInk(pixels: Uint32Array): boolean {
  for (let index = 0; index < pixels.length; index++) if (pixels[index] !== TRANSPARENT) return true
  return false
}

function sameTile(a: Tile | null, b: Tile | null): boolean {
  if (a === b) return true
  const left = a ?? b!
  if (!a || !b) return !hasInk(left)
  for (let index = 0; index < TILE_PIXELS; index++) if (a[index] !== b[index]) return false
  return true
}
