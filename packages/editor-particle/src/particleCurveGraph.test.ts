import { describe, expect, it } from 'vite-plus/test'
import {
  particleCurveGraphAxisY,
  particleCurveGraphExtent,
  particleCurveGraphValueFromNormalized,
  particleCurveGraphY,
  particleCurveHandlePoint,
  particleCurveSlopeFromHandle
} from './particleCurveGraph'

describe('particle curve graph coordinates', () => {
  it('uses a symmetric extent and keeps zero centered', () => {
    expect(particleCurveGraphExtent([0, 4, 2])).toBe(4)
    expect(particleCurveGraphY(0, 4)).toBe(50)
    expect(particleCurveGraphY(0, 400)).toBe(50)
  })

  it('maps the extent endpoints to the graph bounds', () => {
    expect(particleCurveGraphY(-4, 4)).toBe(92)
    expect(particleCurveGraphY(4, 4)).toBe(8)
    expect(particleCurveGraphValueFromNormalized(0.5, 4)).toBe(0)
    expect(particleCurveGraphValueFromNormalized(0, 4)).toBe(-4)
    expect(particleCurveGraphValueFromNormalized(1, 4)).toBe(4)
  })

  it('keeps normalized axis guides stable while curve values use their own extent', () => {
    expect(particleCurveGraphAxisY(-1)).toBe(92)
    expect(particleCurveGraphAxisY(0)).toBe(50)
    expect(particleCurveGraphAxisY(1)).toBe(8)
  })

  it('maps bezier-chain slope handles to and from graph points', () => {
    const handle = particleCurveHandlePoint(0.5, 0, 2, 'right', 4)
    expect(handle.x).toBeCloseTo(62)
    expect(particleCurveSlopeFromHandle(0.5, 0, handle.time, handle.value)).toBeCloseTo(2)
    const left = particleCurveHandlePoint(0.5, 1, -1, 'left', 4)
    expect(left.x).toBeCloseTo(38)
    expect(particleCurveSlopeFromHandle(0.5, 1, left.time, left.value)).toBeCloseTo(-1)
  })

  it('keeps a usable slope delta at curve endpoints', () => {
    const leftAtStart = particleCurveHandlePoint(0, 0, 3, 'left', 4)
    expect(leftAtStart.x).toBeLessThan(0)
    expect(particleCurveSlopeFromHandle(0, 0, leftAtStart.time, leftAtStart.value)).toBeCloseTo(3)
    const rightAtEnd = particleCurveHandlePoint(1, 0, -2, 'right', 4)
    expect(rightAtEnd.x).toBeGreaterThan(100)
    expect(particleCurveSlopeFromHandle(1, 0, rightAtEnd.time, rightAtEnd.value)).toBeCloseTo(-2)
    expect(particleCurveSlopeFromHandle(0, 1, 0, 4)).toBeCloseTo((4 - 1) / -0.12)
  })
})
