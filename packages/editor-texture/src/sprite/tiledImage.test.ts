import { describe, expect, it } from 'vite-plus/test'
import { packRgba, pixelView } from './packedColor'
import { applyPixelPatch, PixelEdit, TILE_SIZE, TiledImage, translateImage } from './tiledImage'
import { randomRgba, seededRandom } from './testImages'

const RED = packRgba(255, 0, 0)
const BLUE = packRgba(0, 0, 255)

function filledTiles(image: TiledImage) {
  return image.tiles.filter(tile => tile !== null).length
}

describe('TiledImage', () => {
  it.each([
    [1, 1],
    [16, 16],
    [33, 17],
    [100, 64],
    [64, 1000]
  ])('round-trips %i×%i RGBA bytes exactly', (width, height) => {
    const bytes = randomRgba(width, height, width * height)
    const image = TiledImage.fromRgba(width, height, bytes)
    expect(image.toRgba()).toEqual(bytes)
    expect(image.get(width - 1, height - 1)).toBe(pixelView(bytes)[width * height - 1])
  })

  it('stores empty regions as null tiles', () => {
    const image = TiledImage.fromRgba(64, 64, new Uint8ClampedArray(64 * 64 * 4))
    expect(filledTiles(image)).toBe(0)
  })

  it('reads a region of a wider buffer', () => {
    const bytes = randomRgba(40, 90, 3)
    const region = TiledImage.fromRgbaRegion(bytes, 40, { x: 0, y: 40, width: 40, height: 40 })
    const whole = TiledImage.fromRgba(40, 90, bytes)
    expect(region.readPixels()).toEqual(whole.readPixels({ x: 0, y: 40, width: 40, height: 40 }))
  })

  it('rejects regions outside the buffer', () => {
    expect(() =>
      TiledImage.fromRgbaRegion(new Uint8Array(16 * 16 * 4), 16, {
        x: 0,
        y: 8,
        width: 16,
        height: 16
      })
    ).toThrow(RangeError)
  })

  it('reads rectangles that leave the image as transparent', () => {
    const image = new TiledImage(4, 4)
    const edit = new PixelEdit(image)
    edit.set(0, 0, RED)
    edit.finish()
    expect(Array.from(image.readPixels({ x: -1, y: -1, width: 2, height: 2 }))).toEqual([
      0,
      0,
      0,
      RED
    ])
  })

  it('compares pixels, not tile identity', () => {
    const a = TiledImage.fromRgba(50, 50, randomRgba(50, 50, 9))
    const b = TiledImage.fromRgba(50, 50, randomRgba(50, 50, 9))
    expect(a.equals(b)).toBe(true)
    const edit = new PixelEdit(b)
    edit.set(49, 49, edit.get(49, 49) ^ 1)
    edit.finish()
    expect(a.equals(b)).toBe(false)
  })
  it('matches a per-pixel reference for random regions and reads', () => {
    const random = seededRandom(11)
    const int = (max: number) => (random() * max) | 0
    for (let trial = 0; trial < 200; trial++) {
      const sourceWidth = 1 + int(130)
      const sourceHeight = 1 + int(130)
      const source = new Uint32Array(sourceWidth * sourceHeight)
      // Sparse ink: most tiles stay empty, and the first ink in a tile lands
      // on arbitrary rows and columns, including partial edge tiles.
      const density = random() < 0.5 ? 0.002 : 0.3
      for (let i = 0; i < source.length; i++)
        if (random() < density) source[i] = (random() * 0xffffffff) >>> 0 || 1
      const x = int(sourceWidth)
      const y = int(sourceHeight)
      const rect = { x, y, width: 1 + int(sourceWidth - x), height: 1 + int(sourceHeight - y) }
      const bytes = new Uint8Array(source.buffer)
      const image = TiledImage.fromRgbaRegion(bytes, sourceWidth, rect)
      const pixel = (px: number, py: number) => source[(rect.y + py) * sourceWidth + rect.x + px]!
      for (let row = 0; row < image.rows; row++)
        for (let column = 0; column < image.columns; column++) {
          let ink = false
          for (let ty = row * TILE_SIZE; ty < Math.min(rect.height, (row + 1) * TILE_SIZE); ty++)
            for (
              let tx = column * TILE_SIZE;
              tx < Math.min(rect.width, (column + 1) * TILE_SIZE);
              tx++
            )
              if (pixel(tx, ty) !== 0) ink = true
          expect(image.tiles[row * image.columns + column] !== null).toBe(ink)
        }
      for (let py = 0; py < rect.height; py++)
        for (let px = 0; px < rect.width; px++) expect(image.get(px, py)).toBe(pixel(px, py))

      const read = {
        x: int(rect.width + 40) - 20,
        y: int(rect.height + 40) - 20,
        width: 1 + int(rect.width + 20),
        height: 1 + int(rect.height + 20)
      }
      const out = image.readPixels(read, new Uint32Array(read.width * read.height).fill(7))
      for (let py = 0; py < read.height; py++)
        for (let px = 0; px < read.width; px++) {
          const ix = read.x + px
          const iy = read.y + py
          const inside = ix >= 0 && iy >= 0 && ix < rect.width && iy < rect.height
          expect(out[py * read.width + px]).toBe(inside ? image.get(ix, iy) : 7)
        }
    }
  })
})

describe('PixelEdit', () => {
  it('copies a tile on first write and leaves clones alone', () => {
    const image = TiledImage.fromRgba(64, 64, randomRgba(64, 64, 4))
    const clone = image.clone()
    const before = image.tiles[0]
    const edit = new PixelEdit(image)
    edit.set(1, 1, RED)
    edit.set(2, 2, RED)
    expect(image.tiles[0]).not.toBe(before)
    expect(clone.tiles[0]).toBe(before)
    expect(image.tiles[1]).toBe(clone.tiles[1])
    expect(edit.original(1, 1)).toBe(clone.get(1, 1))
    expect(image.get(1, 1)).toBe(RED)
  })

  it('records only the tiles it changed and undoes and redoes them', () => {
    const image = TiledImage.fromRgba(100, 100, randomRgba(100, 100, 5))
    const original = image.toRgba()
    const edit = new PixelEdit(image)
    edit.set(5, 5, RED)
    edit.set(99, 99, BLUE)
    const patch = edit.finish()!
    expect(patch.indices).toHaveLength(2)
    expect(patch.bounds).toEqual({ x: 5, y: 5, width: 95, height: 95 })
    const painted = image.toRgba()
    applyPixelPatch(patch, 'undo')
    expect(image.toRgba()).toEqual(original)
    applyPixelPatch(patch, 'redo')
    expect(image.toRgba()).toEqual(painted)
  })

  it('drops tiles that end where they started', () => {
    const image = TiledImage.fromRgba(32, 32, randomRgba(32, 32, 6))
    const tile = image.tiles[0]
    const edit = new PixelEdit(image)
    const value = edit.get(3, 3)
    edit.set(3, 3, RED)
    edit.restore(3, 3)
    expect(edit.get(3, 3)).toBe(value)
    expect(edit.finish()).toBeNull()
    expect(image.tiles[0]).toBe(tile)
  })

  it('frees tiles that become fully transparent', () => {
    const image = new TiledImage(32, 32)
    const first = new PixelEdit(image)
    first.set(0, 0, RED)
    first.finish()
    const erase = new PixelEdit(image)
    erase.set(0, 0, 0)
    const patch = erase.finish()!
    expect(image.tiles[0]).toBeNull()
    expect(patch.bytes).toBe(0)
  })

  it('writes nothing for transparent pixels on empty tiles', () => {
    const image = new TiledImage(64, 64)
    const edit = new PixelEdit(image)
    expect(edit.set(10, 10, 0)).toBe(false)
    edit.fillRect({ x: 0, y: 0, width: 64, height: 64 }, 0)
    expect(edit.finish()).toBeNull()
    expect(filledTiles(image)).toBe(0)
  })

  it('cancels back to the original tiles', () => {
    const image = TiledImage.fromRgba(70, 70, randomRgba(70, 70, 8))
    const tiles = image.tiles.slice()
    const edit = new PixelEdit(image)
    edit.fillRect({ x: 10, y: 10, width: 50, height: 50 }, BLUE)
    edit.cancel()
    expect(image.tiles).toEqual(tiles)
    expect(() => edit.set(0, 0, RED)).toThrow()
  })

  it('fills and writes clipped rectangles across tiles', () => {
    const image = new TiledImage(40, 40)
    const edit = new PixelEdit(image)
    edit.fillRect({ x: 30, y: 30, width: 20, height: 20 }, RED)
    const block = new Uint32Array(4).fill(BLUE)
    edit.writePixels({ x: -1, y: -1, width: 2, height: 2 }, block)
    expect(edit.dirty).toEqual({ x: 0, y: 0, width: 40, height: 40 })
    edit.finish()
    expect(image.get(0, 0)).toBe(BLUE)
    expect(image.get(1, 1)).toBe(0)
    expect(image.get(39, 39)).toBe(RED)
    expect(image.get(29, 30)).toBe(0)
  })
})

describe('translateImage', () => {
  function naive(image: TiledImage, width: number, height: number, dx: number, dy: number) {
    const out = new Uint32Array(width * height)
    for (let y = 0; y < height; y++)
      for (let x = 0; x < width; x++) out[y * width + x] = image.get(x - dx, y - dy)
    return out
  }

  it.each([
    [70, 50, 3, -4],
    [20, 20, -10, -10],
    [64, 64, TILE_SIZE, 0],
    [64, 40, -TILE_SIZE, TILE_SIZE],
    [96, 96, 0, 0]
  ])('moves pixels into a %i×%i canvas by %i,%i', (width, height, dx, dy) => {
    const image = TiledImage.fromRgba(60, 45, randomRgba(60, 45, 11))
    const moved = translateImage(image, width, height, dx, dy)
    expect(moved.readPixels()).toEqual(naive(image, width, height, dx, dy))
    // Nothing outside the image may linger in an edge tile.
    if (width === 64 && height === 40) {
      expect(moved.tiles[2]!.subarray(8 * TILE_SIZE).every(pixel => pixel === 0)).toBe(true)
    }
  })

  it('shares tiles on whole-tile moves', () => {
    const image = TiledImage.fromRgba(64, 64, randomRgba(64, 64, 12))
    const moved = translateImage(image, 128, 64, TILE_SIZE, 0)
    expect(moved.tiles[1]).toBe(image.tiles[0])
  })
})
