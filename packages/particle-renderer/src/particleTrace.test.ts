import { Group, PerspectiveCamera } from '@salplabs/scene'
import { describe, expect, it, vi } from 'vite-plus/test'
import { traceParticleEffect, traceParticlePath } from './particleTrace'
import { ParticleEffectInstance } from './emitter'
import { ParticleRuntime } from './runtime'

const document = (components: Record<string, unknown>) => ({
  path: 'trace.json',
  source: {
    particle_effect: { description: { basic_render_parameters: {} }, components }
  }
})
const STEADY = {
  'minecraft:emitter_rate_steady': { spawn_rate: 30, max_particles: 100 },
  'minecraft:emitter_lifetime_looping': { active_time: 1 },
  'minecraft:emitter_shape_sphere': { radius: 1, direction: 'outwards' },
  'minecraft:particle_lifetime_expression': { max_lifetime: 'math.random(0.5, 1.5)' },
  'minecraft:particle_initial_speed': 'math.random(1, 3)',
  'minecraft:particle_motion_dynamic': { linear_acceleration: [0, -2, 0] }
}
const options = { seed: 5, fixedStep: 1 / 60, maxSubSteps: 600 }

const alive = (effect: {
  particles: readonly { id: number; worldPosition: { x: number; y: number; z: number } }[]
}) =>
  effect.particles
    .map(({ id, worldPosition: at }) => [id, ...[at.x, at.y, at.z].map(v => +v.toFixed(4))])
    .sort((a, b) => a[0]! - b[0]!)

describe('particle traces', () => {
  it('completes a trace when given a zero step', async () => {
    const advance = ParticleEffectInstance.prototype.advance
    const guard = vi
      .spyOn(ParticleEffectInstance.prototype, 'advance')
      .mockImplementation(function (this: ParticleEffectInstance, step, jump) {
        if (step === 0) throw new Error('Trace cannot advance by zero')
        advance.call(this, step, jump)
      })
    try {
      const trace = await traceParticleEffect({
        document: document(STEADY),
        runtime: { fixedStep: 0 },
        duration: 1
      })
      expect(trace.alive).toHaveLength(61)
    } finally {
      guard.mockRestore()
    }
  })

  it.each(['v.r=math.random(0,4); return v.r;', 'v.r=v.r+1; return v.r;'])(
    'runs UV assignments once per replayed step with %s',
    async expression => {
      const source = document({
        'minecraft:emitter_rate_steady': { spawn_rate: 4, max_particles: 1 },
        'minecraft:particle_lifetime_expression': { max_lifetime: 2 },
        'minecraft:particle_motion_dynamic': { linear_acceleration: ['v.r', 0, 0] },
        'minecraft:particle_appearance_billboard': {
          uv: { uv: [expression, 0], uv_size: [1, 1], texture_width: 8, texture_height: 8 }
        }
      })
      const config = { seed: 5, fixedStep: 0.25 }
      const runtime = new ParticleRuntime(config)
      try {
        const effect = await runtime.loadEffect(source)
        runtime.advance(0.5)
        const x = effect.particles[0]!.worldPosition.x
        const value = effect.particles[0]!.variables.r
        expect(x).toBeGreaterThan(0)
        await effect.seek(0.5)
        expect(effect.particles[0]!.worldPosition.x).toBe(x)
        expect(effect.particles[0]!.variables.r).toBe(value)
        runtime.setCamera(new PerspectiveCamera())
        await effect.play()
        runtime.advanceEffectTo(effect, 0.5)
        expect(effect.particles[0]!.variables.r).toBe(value)
        const path = await traceParticlePath(
          { document: source, runtime: config, duration: 0.5 },
          0
        )
        expect(path!.points.at(-1)!.position[0]).toBe(x)
      } finally {
        runtime.dispose()
      }
    }
  )

  it('does not execute UV writes on a rounding remainder after thirty fixed steps', async () => {
    const runtime = new ParticleRuntime(options)
    try {
      const effect = await runtime.loadEffect(
        document({
          'minecraft:emitter_rate_instant': { num_particles: 1 },
          'minecraft:particle_lifetime_expression': { max_lifetime: 2 },
          'minecraft:particle_appearance_billboard': {
            uv: { uv: ['v.r=v.particle_age>0.49 ? v.r+1 : 0; return v.r;', 0], uv_size: [1, 1] }
          }
        })
      )
      runtime.advanceEffectTo(effect, 0.5)
      expect(effect.particles[0]!.variables.r).toBe(1)
    } finally {
      runtime.dispose()
    }
  })

  it.each(['math.random(0,4)', 'math.random (0,4)'])(
    'keeps seeded spawns and UVs aligned after seeking and in traces with %s',
    async expression => {
      const source = document({
        'minecraft:emitter_rate_steady': { spawn_rate: 4, max_particles: 8 },
        'minecraft:emitter_shape_sphere': { radius: 1 },
        'minecraft:particle_lifetime_expression': { max_lifetime: 2 },
        'minecraft:particle_appearance_billboard': {
          uv: {
            uv: [expression, 0],
            uv_size: [1, 1],
            texture_width: 8,
            texture_height: 8
          }
        }
      })
      const config = { seed: 5, fixedStep: 0.25 }
      const runtime = new ParticleRuntime(config)
      try {
        const effect = await runtime.loadEffect(source)
        runtime.advance(0.5)
        const live = alive(effect)
        const uv = effect.particles.map(p => p.uvX)
        const delayed = runtime.attachEffect({ autoStart: false, seed: 5 }, source)
        const play = delayed.play()
        delayed.advance(0.25)
        await play
        delayed.advance(0.25)
        expect(alive(delayed)).toEqual(live)
        expect(delayed.particles.map(p => p.uvX)).toEqual(uv)
        await effect.seek(0.5)
        expect(alive(effect)).toEqual(live)
        expect(effect.particles.map(p => p.uvX)).toEqual(uv)
        const path = await traceParticlePath(
          { document: source, runtime: config, duration: 0.5 },
          1
        )
        expect(path!.points[0]!.position.map(n => +n.toFixed(4))).toEqual(live[1]!.slice(1))
      } finally {
        runtime.dispose()
      }
    }
  )

  it('refreshes query-driven UVs on manual emission and camera updates while paused', async () => {
    let distance = 1
    const runtime = new ParticleRuntime({
      molang: { query: { distance_from_camera: () => distance } }
    })
    try {
      const effect = await runtime.loadEffect(
        document({
          'minecraft:emitter_rate_manual': { max_particles: 2 },
          'minecraft:particle_appearance_billboard': {
            uv: {
              uv: ['query.effect_particle_count', 'query.distance_from_camera'],
              uv_size: [1, 1],
              texture_width: 8,
              texture_height: 8
            }
          }
        })
      )
      effect.emit()
      effect.emit()
      expect(effect.particles.map(p => p.uvX)).toEqual([0.25, 0.25])
      effect.pause()
      distance = 4
      runtime.setCamera(new PerspectiveCamera())
      expect(effect.particles.map(p => p.uvY)).toEqual([0.5, 0.5])
    } finally {
      runtime.dispose()
    }
  })

  it('keeps instant spawns deterministic across a delayed texture and camera changes', async () => {
    const source = document({
      'minecraft:emitter_rate_instant': { num_particles: 1 },
      'minecraft:emitter_lifetime_looping': { active_time: 0.5 },
      'minecraft:emitter_shape_sphere': { radius: 1 },
      'minecraft:particle_lifetime_expression': { max_lifetime: 2 },
      'minecraft:particle_appearance_billboard': {
        uv: { uv: ['math.random(0,1)', 0], uv_size: [1, 1] }
      }
    })
    const runtime = new ParticleRuntime({ fixedStep: 0.25, seed: 5 })
    try {
      const effect = runtime.attachEffect({ autoStart: false }, source)
      const pending = effect.play()
      effect.advance(0.25)
      effect.advance(0.25)
      await pending
      const first = alive(effect)
      const uv = effect.particles.map(p => p.uvX)
      runtime.setCamera(new PerspectiveCamera())
      await effect.seek(0.5)
      expect(alive(effect)).toEqual(first)
      expect(effect.particles.map(p => p.uvX)).toEqual(uv)
    } finally {
      runtime.dispose()
    }
  })

  it('timestamps child events across completed loops on the host clock', async () => {
    const source = document({
      'minecraft:emitter_lifetime_looping': { active_time: 1 },
      'minecraft:emitter_lifetime_events': { timeline: { '0.5': 'pop' } }
    })
    Object.assign(source.source.particle_effect, {
      events: { pop: { particle_effect: { effect: 'child' } } }
    })
    const events: Array<[number | undefined, number | undefined]> = []
    const runtime = new ParticleRuntime({
      fixedStep: 0.25,
      onEffectEvent: event => events.push([event.sourceTime, event.clockTime])
    })
    try {
      const effect = await runtime.loadEffect(source, { clock: { id: Symbol() }, clockStart: 3 })
      for (let i = 0; i < 6; i++) effect.advance(0.25)
      expect(events).toEqual([
        [0.5, 3.5],
        [1.5, 4.5]
      ])
    } finally {
      runtime.dispose()
    }
  })

  it('keeps the full texture for incomplete animated UV pairs', async () => {
    const runtime = new ParticleRuntime({ fixedStep: 0.25 })
    try {
      const effect = await runtime.loadEffect(
        document({
          'minecraft:emitter_rate_instant': { num_particles: 1 },
          'minecraft:particle_appearance_billboard': {
            uv: {
              uv: ['v.particle_age', 0],
              texture_width: 8,
              texture_height: 8
            }
          }
        })
      )
      runtime.advance(0.25)
      expect(effect.particles[0]!.uvWidth).toBe(1)
      expect(effect.particles[0]!.uvHeight).toBe(1)
    } finally {
      runtime.dispose()
    }
  })

  it('updates flipbook dimensions even while the frame is unchanged', async () => {
    const runtime = new ParticleRuntime({ fixedStep: 0.25 })
    try {
      const effect = await runtime.loadEffect(
        document({
          'minecraft:emitter_rate_instant': { num_particles: 1 },
          'minecraft:particle_appearance_billboard': {
            uv: {
              texture_width: '16+16*v.particle_age',
              texture_height: 8,
              flipbook: {
                base_UV: [0, 0],
                size_UV: [8, 8],
                step_UV: [8, 0],
                max_frame: 2,
                frames_per_second: 1
              }
            }
          }
        })
      )
      expect(effect.particles[0]!.uvWidth).toBeCloseTo(0.5)
      runtime.advance(0.5)
      expect(effect.particles[0]!.uvWidth).toBeCloseTo(8 / 24)
    } finally {
      runtime.dispose()
    }
  })

  it('records particles born and lost within a single step', async () => {
    const input = {
      document: document({
        'minecraft:emitter_rate_steady': { spawn_rate: 4, max_particles: 8 },
        'minecraft:particle_lifetime_expression': {
          max_lifetime: 'variable.emitter_age < 0.5 ? 0.1 : 1'
        }
      }),
      runtime: { fixedStep: 0.25 },
      duration: 0.5
    }
    const trace = await traceParticleEffect(input)
    expect(trace.lives).toEqual([
      { id: 0, bornAt: 0, diedAt: 0.25, lifetime: 0.1 },
      { id: 1, bornAt: 0.25, diedAt: null, lifetime: 1 }
    ])
    const short = await traceParticleEffect({ ...input, duration: 0.25 })
    expect(short.lives).toEqual(trace.lives.slice(0, 1))
    expect(short.bounds?.min.every(Number.isFinite)).toBe(true)
    expect(await traceParticlePath(input, 0)).toMatchObject(trace.lives[0]!)
  })

  it('records an emitter event at its firing time, not the previous sample', async () => {
    const source = document({ 'minecraft:emitter_lifetime_events': { timeline: { '0.5': 'pop' } } })
    Object.assign(source.source.particle_effect, {
      events: { pop: { particle_effect: { effect: 'child' } } }
    })
    const trace = await traceParticleEffect({
      document: source,
      runtime: { fixedStep: 0.25 },
      duration: 0.5
    })
    expect(trace.firings.map(event => event.at)).toEqual([0.5])
  })

  it('follow the particles the stage shows, by id', async () => {
    const runtime = new ParticleRuntime(options)
    const effect = await runtime.loadEffect(document(STEADY), { retainOnCompletion: true })
    await runtime.seek(2)
    const trace = await traceParticleEffect({
      document: document(STEADY),
      runtime: options,
      duration: 3
    })
    expect(trace.alive[120]).toBe(effect.particles.length)
    expect(trace.peak).toBe(Math.max(...trace.alive))
    expect(trace.bounds!.max[1]).toBeGreaterThan(trace.bounds!.min[1])
    const picked = effect.particles[3]!
    const path = (await traceParticlePath(
      { document: document(STEADY), runtime: options, duration: 6 },
      picked.id
    ))!
    expect(path.bornAt).toBeCloseTo(picked.bornAt, 6)
    expect(path.diedAt! - path.bornAt).toBeCloseTo(path.lifetime, 1)
    const here = path.points.find(point => Math.abs(point.age - picked.age) < 1e-6)!
    expect(here.position[1]).toBeCloseTo(picked.worldPosition.y, 4)
    expect(trace.lives[picked.id]).toMatchObject({ id: picked.id, lifetime: path.lifetime })
    runtime.dispose()
  })

  it('keeps the paths of the particles it is asked to follow', async () => {
    const input = { document: document(STEADY), runtime: options, duration: 3 }
    const { path } = await traceParticleEffect({ ...input, follows: id => id % 2 === 1 })
    expect(path(2)).toBeNull()
    for (const id of [1, 5, 31]) expect(path(id)).toEqual(await traceParticlePath(input, id))
    expect(path(5)!.points.length).toBeGreaterThan(20)
    expect(path(5)!.diedAt).not.toBeNull()
  })

  it('keeps every channel across a long trace and reads independent points', async () => {
    const trace = await traceParticleEffect({
      document: document({
        'minecraft:emitter_rate_instant': { num_particles: 1 },
        'minecraft:particle_appearance_billboard': { size: [1, 2] },
        'minecraft:particle_appearance_tinting': { color: [0.125, 0.25, 0.5, 1] },
        'minecraft:particle_lifetime_expression': { max_lifetime: 4 }
      }),
      runtime: options,
      duration: 3,
      follows: () => true
    })
    const points = trace.path(0)!.points
    expect(points.length).toBeGreaterThan(120)
    expect(points.at(-1)!.age).toBeGreaterThan(points[0]!.age)
    expect(points.at(-1)!.size).toEqual([1, 2])
    expect(points.at(-1)!.color).toEqual([0.125, 0.25, 0.5, 1])
    points[0]!.position[1] = -999
    expect(trace.path(0)!.points[0]!.position[1]).not.toBe(-999)
  })

  it('say when and how the effect starts others, as the stage does', async () => {
    const source = document({
      ...STEADY,
      'minecraft:emitter_lifetime_looping': { active_time: 1 },
      'minecraft:emitter_lifetime_events': { timeline: { '0.5': 'pop' } }
    })
    Object.assign(source.source.particle_effect, {
      events: { pop: { particle_effect: { effect: 'test:sparks', type: 'emitter' } } }
    })
    const trace = await traceParticleEffect({ document: source, runtime: options, duration: 2.8 })
    expect(trace.firings.map(firing => firing.effect)).toEqual(Array(3).fill('test:sparks'))
    // Every loop counts on from the last.
    expect(trace.firings[1]!.at - trace.firings[0]!.at).toBeCloseTo(1, 1)
    const seeds: (number | undefined)[] = []
    const runtime = new ParticleRuntime({
      ...options,
      onEffectEvent: event => seeds.push(event.seed)
    })
    await runtime.loadEffect(source, { retainOnCompletion: true })
    runtime.advance(2.8)
    expect(trace.firings.map(firing => firing.event.seed)).toEqual(seeds)
    runtime.dispose()
  })
})

describe('editing while playing', () => {
  it('keeps the particles of earlier loops when an unrelated value changes', async () => {
    const runtime = new ParticleRuntime(options)
    const effect = await runtime.loadEffect(document(STEADY), { retainOnCompletion: true })
    await runtime.seek(2.25)
    const before = alive(effect)
    expect(before.some(([id]) => id! < 60)).toBe(true)
    await runtime.particleUpdated({
      path: 'trace.json',
      kind: 'particle',
      revision: 1,
      content: document({
        ...STEADY,
        'minecraft:particle_appearance_billboard': { size: [1, 1] }
      }).source
    })
    expect(alive(effect)).toEqual(before)
    runtime.dispose()
  })
})

describe('preview spawner', () => {
  const MANUAL = {
    'minecraft:emitter_rate_manual': { max_particles: 12 },
    'minecraft:particle_lifetime_expression': { max_lifetime: 0.5 },
    'minecraft:particle_initial_speed': 'math.random(1, 3)'
  }
  it('feeds a manual emitter the same way on every replay', async () => {
    const runtime = new ParticleRuntime(options)
    const effect = await runtime.loadEffect(document(MANUAL), {
      retainOnCompletion: true,
      previewSpawner: { count: 4, interval: 0.25 }
    })
    await runtime.seek(1.1)
    const first = alive(effect)
    expect(first.length).toBe(8)
    await runtime.seek(0.2)
    await runtime.seek(1.1)
    expect(alive(effect)).toEqual(first)
    runtime.dispose()
  })
  it('refills to the maximum once every particle is gone', async () => {
    const trace = await traceParticleEffect({
      document: document(MANUAL),
      runtime: options,
      instance: { previewSpawner: {} },
      duration: 1.2
    })
    expect(trace.peak).toBe(12)
    expect(trace.lives.length).toBe(36)
  })
})

it('moves the attachment with effect time, so particles trail behind it', async () => {
  const transform = new Group()
  const runtime = new ParticleRuntime(options)
  const effect = await runtime.loadEffect(
    document({
      'minecraft:emitter_rate_steady': { spawn_rate: 10, max_particles: 100 },
      'minecraft:emitter_lifetime_looping': { active_time: 5 },
      'minecraft:particle_lifetime_expression': { max_lifetime: 2 }
    }),
    {
      retainOnCompletion: true,
      attachment: { transform },
      beforeStep: seconds => void transform.position.set(seconds * 16, 0, 0)
    }
  )
  await runtime.seek(1)
  const xs = () => effect.particles.map(particle => particle.worldPosition.x)
  const first = xs()
  expect(Math.min(...first)).toBeLessThan(4)
  expect(Math.max(...first)).toBeGreaterThan(12)
  await runtime.seek(0)
  await runtime.seek(1)
  expect(xs()).toEqual(first)
  runtime.dispose()
})

it('lets parametric rotation spin a particle that falls dynamically', async () => {
  const path = (await traceParticlePath(
    {
      document: document({
        'minecraft:emitter_rate_instant': { num_particles: 1 },
        'minecraft:particle_lifetime_expression': { max_lifetime: 1 },
        'minecraft:particle_motion_dynamic': { linear_acceleration: [0, -1, 0] },
        'minecraft:particle_motion_parametric': { rotation: 'v.particle_age * 90' }
      }),
      runtime: options,
      duration: 2
    },
    0
  ))!
  expect(path.points.at(-1)!.position[1]).toBeLessThan(-6)
})
