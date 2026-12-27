import { afterEach, describe, expect, it, vi } from 'vite-plus/test'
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

  vi.stubGlobal('document', {
    createElement: () => {
      const ctx = {
        putImageData() {},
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

  return { canvas, fillRects, outlines, translates, createPattern }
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
