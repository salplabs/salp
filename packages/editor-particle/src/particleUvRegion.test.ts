import { describe, expect, it } from 'vite-plus/test'
import {
  particleFlipbookFrames,
  particleLiteralPair,
  particleUvCellAt,
  particleUvRectFromDrag
} from './particleUvRegion'

describe('particle UV regions', () => {
  it('lists flipbook frames along the step and caps long flipbooks', () => {
    expect(particleFlipbookFrames([56, 88], [8, 8], [-8, 0], 3)).toEqual([
      { x: 56, y: 88, width: 8, height: 8 },
      { x: 48, y: 88, width: 8, height: 8 },
      { x: 40, y: 88, width: 8, height: 8 }
    ])
    expect(particleFlipbookFrames([0, 0], [1, 1], [1, 0], 10_000)).toHaveLength(64)
    expect(particleFlipbookFrames([0, Number.NaN], [1, 1], [1, 0], 2)).toEqual([])
  })

  it('snaps a drag to image pixels and scales it into UV units', () => {
    // 16px image authored as 128 UV units across.
    expect(particleUvRectFromDrag([2.4, 3.9], [5.1, 1.2], [16, 16], [128, 128])).toEqual({
      x: 16,
      y: 8,
      width: 32,
      height: 24
    })
    expect(particleUvRectFromDrag([4.5, 4.5], [4.5, 4.5], [16, 16], [16, 16])).toEqual({
      x: 4,
      y: 4,
      width: 1,
      height: 1
    })
    expect(particleUvRectFromDrag([-5, -5], [40, 40], [16, 8], [16, 8])).toEqual({
      x: 0,
      y: 0,
      width: 16,
      height: 8
    })
    expect(particleUvRectFromDrag([0, 0], [1, 1], [0, 16], [16, 16])).toBeNull()
  })

  it('snaps a click to the grid cell of the current frame size', () => {
    expect(particleUvCellAt([21, 3], [8, 8], [64, 8], [64, 8])).toEqual({
      x: 16,
      y: 0,
      width: 8,
      height: 8
    })
    // 16px image in 128-unit UV space: pixel 9 is UV 72, inside the 64..80 cell.
    expect(particleUvCellAt([9, 15.9], [16, 16], [16, 16], [128, 128])).toEqual({
      x: 64,
      y: 112,
      width: 16,
      height: 16
    })
    expect(particleUvCellAt([100, 100], [8, -8], [64, 8], [64, 8])).toEqual({
      x: 56,
      y: 8,
      width: 8,
      height: -8
    })
    expect(particleUvCellAt([1, 1], [0, 8], [64, 8], [64, 8])).toBeNull()
  })

  it('anchors mirrored frames at the far edges of the clicked cell', () => {
    expect(particleUvCellAt([21, 3], [-8, -8], [64, 8], [64, 8])).toEqual({
      x: 24,
      y: 8,
      width: -8,
      height: -8
    })
  })

  it('reads literal pairs only', () => {
    expect(particleLiteralPair([1, '2'])).toEqual([1, 2])
    expect(particleLiteralPair(['v.x', 2])).toBeNull()
    expect(particleLiteralPair('nope')).toBeNull()
  })
})
