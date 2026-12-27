import { expect, it } from 'vite-plus/test'
import type { ParticleState } from './arena'
import type { ParticleColor } from './config'
import { resolveParticleColor, writeParticleColor } from './particleColors'
import { type CachedExpression, literalNumber } from './particleEvaluation'

/** Samples a tint whose non-numeric expressions name entries of `variables`. */
function sample(color: ParticleColor, variables: Record<string, number> = {}) {
  const names = new Map<CachedExpression, string>()
  const resolved = resolveParticleColor(color, expression => {
    const literal = literalNumber(expression)
    const compiled: CachedExpression = literal === undefined ? {} : { literal }
    names.set(compiled, String(expression))
    return compiled
  })
  const host = {
    evaluateCompiledParticle: (_: ParticleState, expression: CachedExpression) =>
      expression.literal ?? variables[names.get(expression)!]!
  }
  const target = new Float64Array(6)
  writeParticleColor(host, {} as ParticleState, resolved, target, 1)
  expect([target[0], target[5]]).toEqual([0, 0])
  return [...target.subarray(1, 5)]
}

it('resolves hex notations, component arrays and invalid colors', () => {
  expect(sample('#abc')).toEqual([170 / 255, 187 / 255, 204 / 255, 1])
  expect(sample('#80ff0000')).toEqual([1, 0, 0, 128 / 255])
  expect(sample('invalid')).toEqual([1, 1, 1, 1])
  expect(sample([2, '0.5', 'blue'], { blue: -1 })).toEqual([1, 0.5, 0, 1])
  expect(sample({ gradient: {}, interpolant: 't' })).toEqual([1, 1, 1, 1])
})

it('interpolates evenly spaced and keyed gradients', () => {
  const even = { interpolant: 't', gradient: ['#000000', '#ffffff', '#000000'] }
  expect(sample(even, { t: 0.25 })).toEqual([0.5, 0.5, 0.5, 1])
  expect(sample(even, { t: 0.5 })).toEqual([1, 1, 1, 1])
  expect(sample(even, { t: 9 })).toEqual([0, 0, 0, 1])
  // Keys may be authored in any order.
  const keyed = { interpolant: 't', gradient: { '0.8': '#ffffff', '0.4': '#000000' } }
  expect(sample(keyed, { t: 0.1 })).toEqual([0, 0, 0, 1])
  expect(sample(keyed, { t: 0.6 })[0]).toBeCloseTo(0.5)
  expect(sample(keyed, { t: 0.9 })).toEqual([1, 1, 1, 1])
})

it('evaluates expression stops and lets their inputs exceed one', () => {
  const color = {
    interpolant: 't',
    gradient: { 0: [0, 0, 0, 1], 4: ['red', 0, 0, 0] }
  }
  expect(sample(color, { t: 2, red: 0.5 })).toEqual([0.25, 0, 0, 0.5])
  expect(sample(color, { t: 8, red: 0.5 })).toEqual([0.5, 0, 0, 0])
})
