import { describe, expect, it } from 'vite-plus/test'
import { ParticleRuntime } from './runtime'

const EFFECT = {
  path: 'random-burst.json',
  source: {
    particle_effect: {
      description: { basic_render_parameters: {} },
      components: {
        'minecraft:emitter_rate_steady': { spawn_rate: 40, max_particles: 200 },
        'minecraft:emitter_lifetime_looping': { active_time: 3 },
        'minecraft:emitter_shape_sphere': { radius: 1, direction: 'outwards' },
        'minecraft:particle_lifetime_expression': { max_lifetime: 'math.random(0.5, 1.5)' },
        'minecraft:particle_initial_speed': 'math.random(1, 3)',
        'minecraft:particle_motion_dynamic': { linear_acceleration: [0, -2, 0] }
      }
    }
  }
}

const positions = (instance: {
  particles: readonly { worldPosition: { x: number; y: number; z: number } }[]
}) =>
  instance.particles.map(({ worldPosition: p }) =>
    [p.x, p.y, p.z].map(value => Number(value.toFixed(4)))
  )

async function snapshot(seeks: number[]) {
  const runtime = new ParticleRuntime({ seed: 11, fixedStep: 1 / 60, maxSubSteps: 600 })
  const instance = await runtime.loadEffect(EFFECT, { retainOnCompletion: true })
  for (const time of seeks) await runtime.seek(time)
  const particles = positions(instance)
  runtime.dispose()
  return particles
}

describe('deterministic seeking', () => {
  // Scrubbing and stepping in the studio rely on every path to a time
  // landing on the same particles.
  it('lands on the same particles however a time is reached', async () => {
    const direct = await snapshot([1.2])
    expect(direct.length).toBeGreaterThan(10)
    expect(await snapshot([0.3, 1.2])).toEqual(direct)
    expect(await snapshot([2, 1.2])).toEqual(direct)
    expect(await snapshot([1.2, 0, 1.2])).toEqual(direct)
  })
})

describe('independent randomness', () => {
  it('gives each root its own seed', async () => {
    const runtime = new ParticleRuntime({ seed: 11, fixedStep: 1 / 60, maxSubSteps: 600 })
    const first = await runtime.loadEffect(EFFECT, { retainOnCompletion: true })
    const second = await runtime.loadEffect(EFFECT, { retainOnCompletion: true })
    await runtime.seek(1)
    expect(positions(first)).not.toEqual(positions(second))
    runtime.dispose()
  })

  it('gives chained children their own seeds and replays them the same', async () => {
    const child = {
      particle_effect: {
        description: { identifier: 'test:child', basic_render_parameters: {} },
        components: {
          'minecraft:emitter_rate_instant': { num_particles: 6 },
          'minecraft:emitter_lifetime_once': { active_time: 1 },
          'minecraft:emitter_shape_sphere': { radius: 0.5, direction: 'outwards' },
          'minecraft:particle_lifetime_expression': { max_lifetime: 2 },
          'minecraft:particle_initial_speed': 'math.random(1, 5)',
          'minecraft:particle_motion_dynamic': {}
        }
      }
    }
    const parent = {
      path: 'parent.json',
      source: {
        particle_effect: {
          description: { identifier: 'test:parent', basic_render_parameters: {} },
          events: { burst: { particle_effect: { effect: 'test:child', type: 'emitter' } } },
          components: {
            'minecraft:emitter_rate_instant': { num_particles: 1 },
            'minecraft:emitter_lifetime_once': { active_time: 1 },
            'minecraft:emitter_shape_point': {},
            'minecraft:emitter_lifetime_events': { timeline: { '0.1': ['burst', 'burst'] } },
            'minecraft:particle_lifetime_expression': { max_lifetime: 2 }
          }
        }
      }
    }
    const run = async (seeks: number[]) => {
      const runtime = new ParticleRuntime({
        seed: 5,
        fixedStep: 1 / 60,
        maxSubSteps: 600,
        assets: { resolveParticle: () => ({ path: 'child.json', source: child }) }
      })
      await runtime.loadEffect(parent, { retainOnCompletion: true })
      for (const time of seeks) await runtime.seek(time)
      const children = [...runtime.effects]
        .filter(effect => effect.path === 'child.json')
        .map(effect => positions(effect))
      runtime.dispose()
      return children
    }
    const children = await run([0.6])
    expect(children).toHaveLength(2)
    expect(children[0]).not.toEqual(children[1])
    expect(await run([1, 0.6])).toEqual(children)
  })
})
