import { expect, it } from 'vitest'
import { plotParticleExpression } from './runtime/particleValuePlot'

const values = { variables: {}, queries: {}, lifetime: 2 }
const effect = {
  particle_effect: {
    curves: {
      'variable.fade': {
        type: 'linear',
        input: 'v.particle_age / v.particle_lifetime',
        horizontal_range: 1,
        nodes: [1, 0]
      }
    },
    components: {
      'minecraft:particle_initialization': { per_render_expression: 'v.double = v.fade * 2;' }
    }
  }
}
const ends = (expression: string, extra = {}) => {
  const points = plotParticleExpression(effect, expression, { ...values, ...extra })
  return points && [points[0], points.at(-1)]
}

it('follows age, curves, scripts and scenario values from birth to death', () => {
  expect(ends('v.particle_age')).toEqual([0, 2])
  expect(ends('v.fade')).toEqual([1, 0])
  expect(ends('v.double')).toEqual([2, 0])
  expect(ends('q.speed', { queries: { speed: 3 } })).toEqual([3, 3])
})

it('holds randoms still', () => {
  expect(ends('math.random(2, 4)')).toEqual([3, 3])
  expect(ends('v.particle_random_1')).toEqual([0.5, 0.5])
})

it('plots compact names with the same ages and stable randoms', () => {
  expect(ends('v.ParticleAge / v.ParticleLifetime + v.EmitterRandom4')).toEqual([0.5, 1.5])
})
