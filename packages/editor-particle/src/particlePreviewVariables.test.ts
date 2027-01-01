import { describe, expect, it } from 'vite-plus/test'
import { normalizeParticleVariableName, particleVariableReport } from './particlePreviewVariables'

describe('particle preview variables', () => {
  it('reports variables an effect reads without assigning', () => {
    const report = particleVariableReport({
      particle_effect: {
        curves: { 'variable.fade': { type: 'linear', input: 'v.particle_age', nodes: [1, 0] } },
        components: {
          'minecraft:emitter_initialization': {
            creation_expression: 'variable.spin = math.random(0, 1);'
          },
          'minecraft:particle_initial_speed': 'variable.Power * 2 + v.power',
          'minecraft:particle_appearance_billboard': {
            size: ['v.fade * variable.scale', 'variable.spin == 1 ? 1 : 0']
          }
        },
        events: { pop: { expression: 'v.popped = 1;' } }
      }
    })
    expect(report.external).toEqual([
      { name: 'power', reads: 1 },
      { name: 'scale', reads: 1 }
    ])
    expect(report.internal).toEqual(['fade', 'popped', 'spin'])
  })

  it('ignores built-in emitter and particle variables and malformed sources', () => {
    expect(
      particleVariableReport({
        particle_effect: { components: { a: 'variable.emitter_age + v.particle_random_3' } }
      }).external
    ).toEqual([])
    expect(particleVariableReport(null)).toEqual({ external: [], internal: [], queries: [] })
    expect(
      particleVariableReport({
        particle_effect: {
          components: {
            a: 'q.ground_speed + query.life_time',
            b: "query.block_state('x') * Q.Ground_Speed"
          }
        }
      }).queries
    ).toEqual([{ name: 'ground_speed', reads: 2 }])
  })

  it('normalizes typed names', () => {
    expect(normalizeParticleVariableName(' variable.Foo_1 ')).toBe('foo_1')
    expect(normalizeParticleVariableName('v.bar')).toBe('bar')
    expect(normalizeParticleVariableName('1bad')).toBeNull()
  })
})

it('does not request placeholders for compact built-in names', () => {
  expect(
    particleVariableReport({
      particle_effect: {
        components: {
          a: 'v.ParticleAge + variable.EmitterRandom4 + v.ParticleLifetime'
        }
      }
    }).external
  ).toEqual([])
})
