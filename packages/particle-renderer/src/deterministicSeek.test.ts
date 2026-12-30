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

describe('replaying steps that nobody sees', () => {
  const base = EFFECT.source.particle_effect.components
  const billboard = (size: unknown[]) => ({
    size,
    facing_camera_mode: 'lookat_xyz',
    uv: { texture_width: 16, texture_height: 16, uv: [0, 0], uv_size: [8, 8] }
  })
  const cases: Record<string, { components?: object; curves?: object; events?: object }> = {
    'plain motion': {},
    'a look by formula': {
      components: {
        'minecraft:particle_appearance_billboard': billboard([
          '0.1 + variable.particle_age * variable.particle_random_1',
          0.2
        ]),
        'minecraft:particle_appearance_tinting': {
          color: [1, 'variable.particle_age / variable.particle_lifetime', 0, 1]
        }
      }
    },
    'a look that draws random numbers': {
      components: {
        'minecraft:particle_appearance_billboard': billboard(['math.random(0.1, 0.3)', 0.2])
      }
    },
    'a look that sets what motion reads': {
      components: {
        'minecraft:particle_appearance_billboard': billboard([
          'variable.pull = variable.particle_age * 4; return 0.1;',
          0.2
        ]),
        'minecraft:particle_motion_dynamic': { linear_acceleration: [0, 'variable.pull ?? 0', 0] }
      }
    },
    'motion that draws random numbers': {
      components: {
        'minecraft:particle_motion_dynamic': {
          linear_acceleration: ['math.random(-3, 3)', 0, 0]
        }
      }
    },
    'births that draw random numbers': {
      components: {
        'minecraft:particle_lifetime_expression': { max_lifetime: 'math.random(0.3, 0.9)' },
        'minecraft:particle_initial_speed': 'math.random(1, 2) + math.random_integer(0, 2)',
        'minecraft:particle_initial_spin': { rotation: 'math.random(0, 360)' },
        'minecraft:particle_initialization': {
          per_render_expression: 'variable.wave = math.sin(variable.particle_age * 180);'
        },
        'minecraft:particle_motion_dynamic': { linear_acceleration: ['variable.wave', 0, 0] },
        'minecraft:particle_appearance_billboard': billboard(['math.random(0.1, 0.3)', 0.2])
      }
    },
    'random numbers drawn now and then': {
      components: {
        'minecraft:particle_initial_speed':
          'variable.particle_random_1 > 0.5 ? math.random(1, 2) : 1',
        'minecraft:particle_motion_dynamic': {
          linear_acceleration: ['variable.particle_age > 0.2 ? math.random(1, 2) : 0', 0, 0]
        }
      }
    },
    dice: {
      components: {
        'minecraft:particle_initial_speed': 'math.die_roll(3, 0, 1)',
        'minecraft:particle_motion_dynamic': { linear_drag_coefficient: 'math.random(0, 1)' }
      }
    },
    'a value that particles pass on': {
      components: {
        'minecraft:emitter_initialization': { creation_expression: 'temp.speed = 1;' },
        'minecraft:particle_initial_speed': 'temp.speed = temp.speed + 0.01; return temp.speed;'
      }
    },
    'a disc and a parametric path': {
      components: {
        'minecraft:emitter_shape_sphere': undefined,
        'minecraft:emitter_shape_disc': {
          radius: 'math.random(1, 2)',
          plane_normal: ['math.random(0, 1)', 1, 0]
        },
        'minecraft:particle_motion_dynamic': undefined,
        'minecraft:particle_motion_parametric': {
          relative_position: ['math.random(0, 1)', 'variable.particle_age', 0],
          rotation: 'math.random(0, 90)'
        }
      }
    },
    'motion along a curve': {
      curves: {
        'variable.pull': {
          type: 'linear',
          input: 'variable.particle_age',
          horizontal_range: 1,
          nodes: [0, 5, -5]
        }
      },
      components: {
        'minecraft:particle_motion_dynamic': { linear_acceleration: [0, 'variable.pull', 0] }
      }
    },
    'a look along a curve': {
      curves: {
        'variable.grow': { input: 'variable.particle_age', horizontal_range: 1, nodes: [0, 1, 0] }
      },
      components: {
        'minecraft:particle_appearance_billboard': billboard(['variable.grow', 0.2])
      }
    },
    'a curve that an expression adds up': {
      curves: {
        'variable.grow': { input: 'variable.particle_age', horizontal_range: 1, nodes: [0, 1, 0] }
      },
      components: {
        'minecraft:particle_initialization': {
          per_render_expression: 'variable.sum = (variable.sum ?? 0) + variable.grow;'
        },
        'minecraft:particle_appearance_billboard': billboard(['variable.sum', 0.2])
      }
    },
    'a size variable named after random': {
      components: {
        'minecraft:emitter_initialization': { creation_expression: 'variable.random_size = 0.3;' },
        'minecraft:particle_appearance_billboard': billboard([
          'variable.random_size * variable.particle_random_1',
          0.2
        ])
      }
    },
    'a motion variable named after random': {
      components: {
        'minecraft:emitter_initialization': { creation_expression: 'v.random_pull = 3;' },
        'minecraft:particle_motion_dynamic': { linear_acceleration: ['v.random_pull * 2', 0, 0] }
      }
    },
    'curves with odd names': {
      curves: {
        'variable.grow(': { input: 'variable.particle_age', horizontal_range: 1, nodes: [0, 1] },
        'variable.*': { input: 'variable.particle_age', horizontal_range: 1, nodes: [0, 1] }
      }
    },
    'a curve that the texture position adds up': {
      curves: {
        'variable.grow': { input: 'variable.particle_age', horizontal_range: 1, nodes: [0, 1, 0] }
      },
      components: {
        'minecraft:particle_motion_dynamic': { linear_acceleration: [0, 'variable.sum ?? 0', 0] },
        'minecraft:particle_appearance_billboard': {
          ...billboard([0.1, 0.2]),
          uv: {
            texture_width: 16,
            texture_height: 16,
            uv: ['variable.sum = (variable.sum ?? 0) + variable.grow; return variable.sum;', 0],
            uv_size: [8, 8]
          }
        }
      }
    },
    'a kill plane': { components: { 'minecraft:particle_kill_plane': [0, 1, 0, 1] } },
    'events of particles': {
      events: { grow: { expression: 'variable.speed = (variable.speed ?? 1) + 0.1;' } },
      components: {
        'minecraft:particle_initial_speed': 'variable.speed ?? 1',
        'minecraft:emitter_initialization': { creation_expression: 'variable.speed = 1;' },
        'minecraft:particle_lifetime_events': { expiration_event: 'grow' }
      }
    }
  }
  it.each(Object.entries(cases))('ends like playback, with %s', async (_, extra) => {
    const { particle_effect: effect } = EFFECT.source
    const document = {
      ...EFFECT,
      source: {
        particle_effect: { ...effect, ...extra, components: { ...base, ...extra.components } }
      }
    }
    const fixedStep = 1 / 60
    const start = async () => {
      const runtime = new ParticleRuntime({ seed: 11, fixedStep })
      return { runtime, instance: await runtime.loadEffect(document, { retainOnCompletion: true }) }
    }
    const played = await start()
    const sought = await start()
    const replaced = await start()
    // Past the end of a loop.
    for (let step = 0; step < 250; step++)
      for (const { instance } of [played, replaced]) instance.advance(fixedStep)
    await sought.runtime.seek(played.instance.elapsedTimeSeconds)
    await replaced.instance.replace(document)
    const state = ({ instance }: typeof played) =>
      instance.arena.activeParticles.map(({ id, slot, age, worldPosition, size, color }) => [
        id,
        age,
        ...worldPosition.toArray(),
        size.x,
        size.y,
        ...color.toArray(),
        ...instance.arena.columns.worldQuaternion.subarray(slot * 4, slot * 4 + 4)
      ])
    expect(state(played).length).toBeGreaterThan(10)
    expect(state(sought)).toEqual(state(played))
    expect(state(replaced)).toEqual(state(played))
    // A random number too many or too few only shows in what comes next.
    for (let step = 0; step < 30; step++)
      for (const { instance } of [played, sought, replaced]) instance.advance(fixedStep)
    expect(state(sought)).toEqual(state(played))
    expect(state(replaced)).toEqual(state(played))
    for (const { runtime } of [played, sought, replaced]) runtime.dispose()
  })

  it('shows the look of the step in which an event paused', async () => {
    const { particle_effect: effect } = EFFECT.source
    const document = {
      ...EFFECT,
      source: {
        particle_effect: {
          ...effect,
          events: { ping: { sound_effect: { event_name: 'ping' } } },
          components: {
            ...base,
            'minecraft:emitter_lifetime_events': { timeline: { '0.5': 'ping' } },
            'minecraft:particle_appearance_billboard': billboard(['math.random(0.1, 0.3)', 0.2])
          }
        }
      }
    }
    const fixedStep = 1 / 60
    const start = async () => {
      let paused = 0
      const runtime: ParticleRuntime = new ParticleRuntime({
        seed: 11,
        fixedStep,
        onSoundEvent: () => {
          paused++
          for (const effect of runtime.effects) effect.pause()
        }
      })
      const instance = await runtime.loadEffect(document, { retainOnCompletion: true })
      return { runtime, instance, paused: () => paused }
    }
    const played = await start()
    const sought = await start()
    for (let step = 0; step < 60; step++) played.instance.advance(fixedStep)
    await sought.runtime.seek(1)
    const sizes = ({ instance }: typeof played) =>
      instance.arena.activeParticles.map(({ size }) => size.x)
    expect(played.paused()).toBe(1)
    expect(sought.paused()).toBe(1)
    expect(sizes(played).length).toBeGreaterThan(5)
    expect(sizes(sought)).toEqual(sizes(played))
    for (const { runtime } of [played, sought]) runtime.dispose()
  })
})
