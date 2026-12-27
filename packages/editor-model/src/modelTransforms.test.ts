import { describe, expect, it } from 'vite-plus/test'
import {
  previewToModelPositionDelta,
  previewToModelRotationDelta,
  screenAlignedAxes,
  snapMovedModelValue,
  snapToStep
} from './modelTransforms'

describe('model transform snapping', () => {
  it('converts preview translation and rotation deltas into model axes', () => {
    expect(previewToModelPositionDelta([2, 3, 4])).toEqual([-2, 3, 4])
    expect(previewToModelRotationDelta([10, 20, 30])).toEqual([-10, -20, 30])
  })

  it('preserves a coordinate on an axis that did not move', () => {
    expect(snapMovedModelValue(8.5, true, 0)).toBe(8.5)
    expect(snapMovedModelValue(1.4, true, 1)).toBe(1)
  })

  it('does not snap when snapping is disabled', () => {
    expect(snapMovedModelValue(8.5, false, 1)).toBe(8.5)
  })

  it('snaps to fractional steps without float noise', () => {
    expect(snapToStep(1.3, 0.25)).toBe(1.25)
    expect(snapToStep(0.1 + 0.2, 0.1)).toBe(0.3)
    expect(snapToStep(3.04, 0.0625)).toBe(3.0625)
    expect(snapMovedModelValue(2.6, true, 1, 0.5)).toBe(2.5)
  })
})

describe('screenAlignedAxes', () => {
  it('maps screen directions to the dominant world axes', () => {
    // Identity: camera looks down -Z, right = +X, up = +Y.
    expect(screenAlignedAxes([0, 0, 0, 1])).toEqual({
      right: { axis: 0, sign: 1 },
      up: { axis: 1, sign: 1 }
    })
    // Yaw 180°: looking down +Z (front view of a north-facing entity), right = -X.
    expect(screenAlignedAxes([0, 1, 0, 0])).toEqual({
      right: { axis: 0, sign: -1 },
      up: { axis: 1, sign: 1 }
    })
    // Pitch -90°: looking straight down, screen up = -Z.
    const half = Math.SQRT1_2
    expect(screenAlignedAxes([-half, 0, 0, half])).toEqual({
      right: { axis: 0, sign: 1 },
      up: { axis: 2, sign: -1 }
    })
  })
})
