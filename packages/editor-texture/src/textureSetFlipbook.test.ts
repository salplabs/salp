import { afterEach, describe, expect, it, vi } from 'vite-plus/test'
import { image } from '../test/image'
import { buildResolvedFlipbook } from './flipbook'
import {
  advanceFlipbookPlayback,
  extractTextureSetFrame,
  flipbookIntervalMs,
  validateTextureSetFlipbookLayers
} from './textureSetFlipbook'

describe('texture-set flipbook material adapter', () => {
  afterEach(() => vi.unstubAllGlobals())

  it('extracts the requested source slot for material layers', () => {
    class TestImageData {
      width: number
      height: number
      data: Uint8ClampedArray

      constructor(data: Uint8ClampedArray, width: number, height: number) {
        this.data = data
        this.width = width
        this.height = height
      }
    }
    vi.stubGlobal('ImageData', TestImageData)
    const resolved = buildResolvedFlipbook(
      {
        flipbook_texture: 'textures/blocks/test',
        frames: [1, 0],
        ticks_per_frame: 2
      },
      1,
      2
    )
    const strip = image(1, 2, [10, 20, 30, 255, 100, 110, 120, 255])
    const frame = extractTextureSetFrame(
      strip,
      resolved.layout.playbackSequence[0]!,
      resolved.layout
    )
    expect(Array.from(frame.data)).toEqual([100, 110, 120, 255])
  })

  it('requires all image-backed linked maps to match the color strip', () => {
    const resolved = buildResolvedFlipbook(
      { flipbook_texture: 'textures/blocks/test', frames: [0, 1] },
      2,
      4
    )
    expect(
      validateTextureSetFlipbookLayers(resolved, {
        color: image(2, 4, new Array(32).fill(255)),
        normal: image(2, 4, new Array(32).fill(128))
      })
    ).toEqual({ valid: true, message: null })

    const invalid = validateTextureSetFlipbookLayers(resolved, {
      color: image(2, 4, new Array(32).fill(255)),
      normal: image(2, 2, new Array(16).fill(128))
    })
    expect(invalid.valid).toBe(false)
    expect(invalid.message).toContain('normal')
  })

  it('extracts synchronized frames from every compatible material layer', () => {
    const resolved = buildResolvedFlipbook(
      { flipbook_texture: 'textures/blocks/test', frames: [1, 0] },
      2,
      4
    )
    const color = image(
      2,
      4,
      [
        10, 0, 0, 255, 11, 0, 0, 255, 20, 0, 0, 255, 21, 0, 0, 255, 30, 0, 0, 255, 31, 0, 0, 255,
        40, 0, 0, 255, 41, 0, 0, 255
      ]
    )
    const normal = image(
      2,
      4,
      [
        110, 0, 0, 255, 111, 0, 0, 255, 120, 0, 0, 255, 121, 0, 0, 255, 130, 0, 0, 255, 131, 0, 0,
        255, 140, 0, 0, 255, 141, 0, 0, 255
      ]
    )
    const slot = resolved.layout.playbackSequence[0]!

    expect(
      Array.from(extractTextureSetFrame(color, slot, resolved.layout).data.slice(0, 8))
    ).toEqual([30, 0, 0, 255, 31, 0, 0, 255])
    expect(
      Array.from(extractTextureSetFrame(normal, slot, resolved.layout).data.slice(0, 8))
    ).toEqual([130, 0, 0, 255, 131, 0, 0, 255])
  })

  it('allows uniform-only linked layers without imposing image dimensions', () => {
    const resolved = buildResolvedFlipbook(
      { flipbook_texture: 'textures/blocks/test', frames: [0, 1] },
      2,
      4
    )
    expect(
      validateTextureSetFlipbookLayers(resolved, {
        color: image(2, 4, new Array(32).fill(255)),
        normal: null,
        metalness: null
      }).valid
    ).toBe(true)
  })

  it('advances its independent playback using Bedrock ticks per frame', () => {
    expect(flipbookIntervalMs(2)).toBe(100)
    expect(advanceFlipbookPlayback(0, 99, 3, 2)).toEqual({
      step: 0,
      remainingMs: 99,
      advanced: false
    })
    expect(advanceFlipbookPlayback(0, 250, 3, 2)).toEqual({
      step: 2,
      remainingMs: 50,
      advanced: true
    })
    expect(advanceFlipbookPlayback(2, 100, 3, 2).step).toBe(0)
  })
})
