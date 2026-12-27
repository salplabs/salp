import { describe, expect, it } from 'vite-plus/test'
import { readParticleCurveShape, sampleParticleCurve } from './particleCurve'

const sample = (curve: unknown, input: number) =>
  sampleParticleCurve(readParticleCurveShape(curve)!, input)

describe('sampleParticleCurve', () => {
  it('samples evenly spaced nodes', () => {
    expect(sample({ type: 'linear', nodes: [0, 1, 0] }, 0.25)).toBe(0.5)
    expect(sample({ type: 'bezier', nodes: [0, 1, 1, 0] }, 0.5)).toBe(0.75)
  })
  it('treats the outer catmull_rom nodes as controls', () => {
    const curve = { type: 'catmull_rom', nodes: [9, 1, 2, 9] }
    expect(sample(curve, 0)).toBe(1)
    expect(sample(curve, 1)).toBe(2)
  })
  it('samples keyed chains through their slopes', () => {
    const curve = {
      type: 'bezier_chain',
      nodes: { '0': { value: 0, slope: 0 }, '1': { value: 1, slope: 0 } }
    }
    expect(sample(curve, 0.5)).toBe(0.5)
    expect(sample(curve, 0.25)).toBeCloseTo(0.15625)
  })
  it('leaves a node from its right value and arrives at its left value', () => {
    const curve = {
      type: 'bezier_chain',
      nodes: {
        '0': { left_value: 9, right_value: 1, slope: 0 },
        '0.5': { left_value: 1, right_value: 5, slope: 0 },
        '1': { left_value: 5, right_value: 9, slope: 0 }
      }
    }
    expect([0, 0.25, 0.75, 1].map(input => sample(curve, input))).toEqual([1, 1, 5, 5])
  })
  it('refuses nodes that need Molang', () => {
    expect(readParticleCurveShape({ nodes: [0, 'math.random(0, 1)'] })).toBeNull()
    expect(readParticleCurveShape({ nodes: [] })).toBeNull()
  })
})
