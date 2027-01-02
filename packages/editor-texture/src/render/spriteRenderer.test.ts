import { afterEach, describe, expect, it, vi } from 'vite-plus/test'
import { PixelEdit, TiledImage } from '../sprite/tiledImage'
import { createSprite } from '../sprite/spriteEdits'
import {
  DARK_RENDER_THEME,
  LIGHT_RENDER_THEME,
  SpriteRenderer,
  type RenderOverlays
} from './spriteRenderer'

const OVERLAYS: RenderOverlays = {
  grid: false,
  tileMode: false,
  selection: null,
  marquee: null,
  brush: null,
  mirrorX: false,
  mirrorY: false
}

function mockCanvasEnvironment() {
  const fillRects: Array<{ x: number; y: number; w: number; h: number; style: unknown }> = []
  const translates: Array<[number, number]> = []
  let fillStyle: unknown = null
  const outlines: Array<[number, number, number, number]> = []
  const createPattern = vi.fn(() => ({ tag: 'checker' }) as unknown as CanvasPattern)

  const mainCtx = {
    setTransform() {},
    save() {},
    restore() {},
    beginPath() {},
    rect(x: number, y: number, w: number, h: number) {
      outlines.push([x, y, w, h])
    },
    clip() {},
    translate(x: number, y: number) {
      translates.push([x, y])
    },
    drawImage() {},
    strokeRect() {},
    moveTo() {},
    lineTo() {},
    stroke() {},
    putImageData() {},
    createPattern,
    fillRect(x: number, y: number, w: number, h: number) {
      fillRects.push({ x, y, w, h, style: fillStyle })
    },
    get fillStyle() {
      return fillStyle
    },
    set fillStyle(value: unknown) {
      fillStyle = value
    },
    set strokeStyle(_: unknown) {},
    set lineWidth(_: unknown) {},
    set globalAlpha(_: unknown) {},
    set imageSmoothingEnabled(_: unknown) {}
  }

  const upload = vi.fn<(image: ImageData, x: number, y: number) => void>()
  vi.stubGlobal('document', {
    createElement: () => {
      const ctx = {
        putImageData: upload,
        fillRect() {}
      }
      return { width: 0, height: 0, getContext: () => ctx }
    }
  })
  vi.stubGlobal(
    'ImageData',
    class {
      constructor(
        readonly data: Uint8ClampedArray,
        readonly width: number,
        readonly height: number
      ) {}
    }
  )

  const canvas = {
    width: 0,
    height: 0,
    getContext: () => mainCtx as unknown as CanvasRenderingContext2D
  } as unknown as HTMLCanvasElement

  return { upload, canvas, fillRects, outlines, translates, createPattern }
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('SpriteRenderer checkerboard', () => {
  it('draws with a cached 16x16 CanvasPattern and rebuilds it only when theme colors change', () => {
    const env = mockCanvasEnvironment()
    const renderer = new SpriteRenderer(env.canvas)
    renderer.resize(1920, 1080, 1)
    renderer.setFrame(createSprite(16, 16), 'f1')
    renderer.camera = { x: 40, y: 24, zoom: 120 }

    renderer.draw(OVERLAYS)
    expect(env.createPattern).toHaveBeenCalledTimes(1)
    // 1 backdrop fillRect + 1 checkerboard pattern fillRect.
    expect(env.fillRects).toHaveLength(2)
    expect(env.translates).toEqual([[40, 24]])
    expect(env.fillRects[1]).toEqual({
      x: 0,
      y: 0,
      w: 1880,
      h: 1056,
      style: { tag: 'checker' }
    })

    // Second frame with the same theme reuses the cached pattern.
    env.fillRects.length = 0
    renderer.draw(OVERLAYS)
    expect(env.createPattern).toHaveBeenCalledTimes(1)
    expect(env.fillRects).toHaveLength(2)

    // Tile mode draws 1 pattern fillRect per visible tile copy (9 total + 1 backdrop).
    env.fillRects.length = 0
    renderer.camera = { x: 640, y: 360, zoom: 40 }
    renderer.draw({ ...OVERLAYS, tileMode: true })
    expect(env.createPattern).toHaveBeenCalledTimes(1)
    expect(env.fillRects).toHaveLength(10)

    // Theme color change invalidates and recreates the pattern once.
    renderer.theme = LIGHT_RENDER_THEME
    renderer.draw(OVERLAYS)
    expect(env.createPattern).toHaveBeenCalledTimes(2)
    renderer.theme = { ...LIGHT_RENDER_THEME }
    renderer.draw(OVERLAYS)
    expect(env.createPattern).toHaveBeenCalledTimes(2)
    renderer.theme = DARK_RENDER_THEME
    renderer.draw(OVERLAYS)
    expect(env.createPattern).toHaveBeenCalledTimes(3)
  })
})

describe('SpriteRenderer model faces', () => {
  it('outlines each face where its texels are drawn', () => {
    const env = mockCanvasEnvironment()
    const renderer = new SpriteRenderer(env.canvas)
    renderer.resize(400, 400, 1)
    renderer.setFrame(createSprite(16, 16), 'f1')
    renderer.camera = { x: 10, y: 20, zoom: 8 }
    renderer.draw({ ...OVERLAYS, uv: [{ x: 1, y: 2, width: 4, height: 3 }] })
    expect(env.outlines).toEqual([[18.5, 36.5, 32, 24]])
  })
})

it.each([16, 513])('updates only one texel of both ghosts and the filtered %i² frame', size => {
  const { canvas, upload } = mockCanvasEnvironment()
  const renderer = new SpriteRenderer(canvas)
  const neighbor = new TiledImage(size, size)
  const current = new TiledImage(size, size)
  const sprite = createSprite(size, size, [neighbor, current, neighbor])
  const onion = { before: 'f1', after: 'f3' }
  const edit = new PixelEdit(neighbor)
  edit.set(3, 4, 0xff884422)
  edit.finish()
  renderer.setDisplayFilter(pixels => {
    pixels.fill(0xffffffff)
  })
  renderer.setFrame(sprite, 'f2', undefined, onion)
  upload.mockClear()
  const stroke = new PixelEdit(current)
  stroke.set(3, 4, 0xff884422)
  const dirty = stroke.finish()!.bounds
  renderer.setFrame(sprite, 'f2', dirty, onion)
  expect(
    upload.mock.calls.map(([image, x, y]) => [x, y, image.data.byteLength, image.data[3]])
  ).toEqual([
    [3, 4, 4, 0],
    [3, 4, 4, 0],
    [3, 4, 4, 255]
  ])
  expect(renderer.pixelAt(3, 4)).toBe(0xff884422)
  upload.mockClear()
  renderer.setFrame(sprite, 'f2', null, onion)
  expect(upload).not.toHaveBeenCalled()
  expect(renderer.heldBytes()).toBe(3 * size * size * 4)
  renderer.setFrame(sprite, 'f2', null)
  expect(renderer.heldBytes()).toBe(size * size * 4)
})

it('keeps the cursor anchored to the device pixel while zooming at fractional DPI', () => {
  const { canvas } = mockCanvasEnvironment()
  const renderer = new SpriteRenderer(canvas)
  renderer.resize(400, 200, 1.5)
  renderer.setFrame(createSprite(16, 16), 'f1')
  renderer.camera = renderer.fit()
  const before = renderer.toTexel(135, 85)
  const next = renderer.zoomAt(135, 85, 11.1)
  renderer.camera = next
  const after = renderer.toTexel(135, 85)
  expect(Number.isInteger(next.zoom * 1.5)).toBe(true)
  expect(Math.abs(after.x - before.x) * next.zoom * 1.5).toBeLessThanOrEqual(0.50001)
  expect(Math.abs(after.y - before.y) * next.zoom * 1.5).toBeLessThanOrEqual(0.50001)
  expect(canvas.width).toBe(600)
})
