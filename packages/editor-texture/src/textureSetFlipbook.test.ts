import { describe, expect, it } from 'vite-plus/test'
import { image } from '../test/image'
import { buildResolvedFlipbook } from './flipbook'
import {
  advanceFlipbookPlayback,
  flipbookIntervalMs,
  validateTextureSetFlipbookLayers
} from './textureSetFlipbook'

describe('texture-set flipbook material adapter', () => {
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
