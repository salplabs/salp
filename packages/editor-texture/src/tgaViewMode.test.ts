import { describe, expect, it } from 'vite-plus/test'
import { applyTgaViewMode, fitTgaPaintColor } from './tgaViewMode'

/** Packed RGBA with alpha in the high byte, as the sprite renderer composites. */
const rgba = (r: number, g: number, b: number, a: number) =>
  ((a << 24) | (b << 16) | (g << 8) | r) >>> 0

describe('applyTgaViewMode', () => {
  it('shows every pixel opaque in all mode', () => {
    const pixels = new Uint32Array([rgba(255, 0, 0, 128), rgba(0, 255, 0, 0)])
    applyTgaViewMode(pixels, 'all')
    expect([...pixels]).toEqual([rgba(255, 0, 0, 255), rgba(0, 255, 0, 255)])
  })

  it('hides colorable pixels in normal mode', () => {
    const pixels = new Uint32Array([rgba(255, 0, 0, 128), rgba(0, 255, 0, 255)])
    applyTgaViewMode(pixels, 'normal')
    expect([...pixels]).toEqual([rgba(255, 0, 0, 0), rgba(0, 255, 0, 255)])
  })

  it('shows only the colorable pixels, including transparent ones', () => {
    const pixels = new Uint32Array([rgba(255, 0, 0, 128), rgba(0, 255, 0, 255), rgba(0, 0, 9, 0)])
    applyTgaViewMode(pixels, 'colorable')
    expect([...pixels]).toEqual([rgba(255, 0, 0, 255), rgba(0, 255, 0, 0), rgba(0, 0, 9, 255)])
  })
})

describe('fitTgaPaintColor', () => {
  it('paints opaque on the normal layer and partial alpha on the colorable mask', () => {
    expect(fitTgaPaintColor(rgba(1, 2, 3, 40), 'normal')).toBe(rgba(1, 2, 3, 255))
    expect(fitTgaPaintColor(rgba(1, 2, 3, 255), 'colorable')).toBe(rgba(1, 2, 3, 254))
    expect(fitTgaPaintColor(rgba(1, 2, 3, 0), 'colorable')).toBe(rgba(1, 2, 3, 1))
    expect(fitTgaPaintColor(rgba(1, 2, 3, 0), 'all')).toBe(rgba(1, 2, 3, 0))
  })
})
