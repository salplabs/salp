import { expect, it } from 'vite-plus/test'
import { parseParticleDocument } from './config'
import { ParticleRuntime } from './runtime'

const expression = (source: string) => ({ expression: source, version: 12 })

it('normalizes versioned sizes, custom directions, curves, colors and events', async () => {
  const source = {
    particle_effect: {
      components: {
        'minecraft:emitter_rate_instant': { num_particles: expression('1') },
        'minecraft:emitter_lifetime_once': { active_time: expression('2') },
        'minecraft:emitter_initialization': { creation_expression: expression('v.created = 1') },
        'minecraft:particle_lifetime_expression': { max_lifetime: expression('3') },
        'minecraft:particle_lifetime_events': { creation_event: 'spawn' },
        'minecraft:particle_appearance_billboard': {
          size: [expression('v.particle_random_1 > 0.5 ? 0.1 : 0.15'), expression('0.15')],
          direction: {
            mode: 'custom',
            custom_direction: [expression('1'), expression('2'), expression('3')]
          }
        },
        'minecraft:particle_appearance_tinting': {
          color: {
            interpolant: expression('0.5'),
            gradient: { 0: [expression('0.2'), 0, 0, 1], 1: [1, 1, 1, 1] }
          }
        }
      },
      curves: {
        'v.curve': {
          type: 'linear',
          input: expression('0.5'),
          horizontal_range: expression('1'),
          nodes: [expression('2'), expression('4')]
        }
      },
      events: {
        spawn: {
          sequence: [{ expression: expression('v.spawned = 1') }, { expression: 'v.ordinary = 1' }]
        }
      }
    }
  }
  const original = JSON.stringify(source)
  const config = parseParticleDocument(source)
  expect(config.size).toEqual(['v.particle_random_1 > 0.5 ? 0.1 : 0.15', '0.15'])
  expect(config.directionCustom).toEqual(['1', '2', '3'])
  expect(config.curves['v.curve']).toMatchObject({
    input: '0.5',
    horizontal_range: '1',
    nodes: ['2', '4']
  })
  expect(config.color).toMatchObject({ interpolant: '0.5', gradient: { 0: ['0.2', 0, 0, 1] } })
  expect(parseParticleDocument(source)).toBe(config)
  const runtime = new ParticleRuntime({ fixedStep: 1 / 60 })
  try {
    const instance = await runtime.loadEffect({ path: 'versioned.json', source })
    expect(instance.particles).toHaveLength(1)
    expect(instance.expressions.emitterVariables).toMatchObject({
      created: 1,
      spawned: 1,
      ordinary: 1
    })
    runtime.advance(1 / 60)
    expect(instance.particles[0]!.variables.curve).toBeCloseTo(3)
  } finally {
    runtime.dispose()
  }
  expect(JSON.stringify(source)).toBe(original)
})
