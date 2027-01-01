import { describe, expect, it } from 'vite-plus/test'
import { blockFaceUvRects } from './blockUv'
import { UV_FACES } from './cubeUv'

const pick = (rect: { uv: number[]; size: number[] }) => [...rect.uv, ...rect.size]

describe('block UVs', () => {
  it('gives every face of a full block the whole texture', () => {
    const rects = blockFaceUvRects([-8, 0, -8], [16, 16, 16])
    for (const face of UV_FACES) expect(pick(rects[face]), face).toEqual([0, 0, 16, 16])
  })

  it("cuts a bottom slab's sides from the texture's lower half", () => {
    const rects = blockFaceUvRects([-8, 0, -8], [16, 8, 16])
    for (const face of ['north', 'south', 'east', 'west'] as const)
      expect(pick(rects[face]), face).toEqual([0, 8, 16, 8])
    expect(pick(rects.up)).toEqual([0, 0, 16, 16])
    expect(pick(rects.down)).toEqual([0, 0, 16, 16])
  })

  it('places a post where it stands in the block, mirrored on opposite sides', () => {
    // A 2×16×2 post in the block's north-west corner.
    const rects = blockFaceUvRects([-8, 0, -8], [2, 16, 2])
    expect(rects.north.size).toEqual([2, 16])
    expect(rects.south.size).toEqual([2, 16])
    // Seen from the north the west side is on the right; from the south, on the left.
    expect(rects.north.uv[0] + rects.south.uv[0]).toBe(14)
    for (const face of UV_FACES) {
      const [u, v, w, h] = pick(rects[face])
      expect(Math.min(u!, u! + w!), face).toBeGreaterThanOrEqual(0)
      expect(Math.max(v!, v! + h!), face).toBeLessThanOrEqual(16)
    }
  })
})
