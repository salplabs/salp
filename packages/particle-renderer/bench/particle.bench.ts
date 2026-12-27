import { describe, test } from 'vite-plus/test'
import { DataTexture, RGBAFormat, UnsignedByteType } from 'three'
import { ParticleRuntime } from '../src/runtime'
import type { ParticleProfileSample } from '../src/types'

function fixture(path: string) {
  return {
    path,
    source: {
      particle_effect: {
        description: {
          identifier: path,
          basic_render_parameters: {
            material: 'particles_blend',
            texture: 'textures/particle/atlas'
          }
        },
        components: {
          'minecraft:emitter_rate_instant': { num_particles: 500 },
          'minecraft:emitter_lifetime_once': { active_time: 10 },
          'minecraft:particle_lifetime_expression': { max_lifetime: 100 },
          'minecraft:particle_initial_speed': 'math.random(0.5, 2)',
          'minecraft:particle_motion_dynamic': {
            linear_acceleration: [0, 0.25, 0],
            linear_drag_coefficient: 0.1
          },
          'minecraft:emitter_shape_sphere': {
            radius: 2,
            surface_only: false,
            direction: 'outwards'
          },
          'minecraft:particle_appearance_billboard': {
            size: ['0.25 + variable.particle_random_1 * 0.1', '0.25'],
            facing_camera_mode: 'rotate_xyz',
            uv: {
              texture_width: 64,
              texture_height: 16,
              uv: ['math.round(variable.particle_random_1 * 3) * 16', 0],
              uv_size: [16, 16]
            }
          },
          'minecraft:particle_appearance_tinting': {
            color: {
              interpolant: 'variable.particle_age / variable.particle_lifetime',
              gradient: {
                '0': '#ffffffff',
                '1': '#80ffffff'
              }
            }
          }
        }
      }
    }
  }
}

describe('particle renderer hot path', () => {
  test('advance two synchronous 500-particle emitters', async ({ bench }) => {
    await bench('advance two synchronous 500-particle emitters', () => {
      runtime.advance(1 / 60)
    }).run()
  })

  test('recreate two synchronous 500-particle bursts', async ({ bench }) => {
    await bench('recreate two synchronous 500-particle bursts', async () => {
      await Promise.all([burstA.reset(), burstB.reset()])
    }).run()
  })

  // Editor frame stepping 10 seconds into a busy looping effect.
  test('step one frame forward at 10s', async ({ bench }) => {
    await bench('step one frame forward at 10s', async () => {
      stepTime += 1 / 60
      await stepRuntime.seek(stepTime)
    }).run()
  })
})

const stepRuntime = new ParticleRuntime({ maxParticles: 1000, maxSubSteps: 8 })
await stepRuntime.loadEffect({
  path: 'step.json',
  source: {
    particle_effect: {
      description: { identifier: 'bench:step', basic_render_parameters: {} },
      components: {
        'minecraft:emitter_rate_steady': { spawn_rate: 200, max_particles: 1000 },
        'minecraft:emitter_lifetime_looping': { active_time: 1000 },
        'minecraft:emitter_shape_sphere': { radius: 1, direction: 'outwards' },
        'minecraft:particle_lifetime_expression': { max_lifetime: 4 },
        'minecraft:particle_initial_speed': 2,
        'minecraft:particle_motion_dynamic': { linear_acceleration: [0, -1, 0] }
      }
    }
  }
})
let stepTime = 10
await stepRuntime.seek(stepTime)

const pixels = new Uint8Array(64 * 16 * 4).fill(255)
const texture = new DataTexture(pixels, 64, 16, RGBAFormat, UnsignedByteType)
texture.needsUpdate = true
const runtime = new ParticleRuntime({
  maxParticles: 1000,
  maxSubSteps: 1,
  assets: { resolveTexture: () => texture }
})
await runtime.loadEffect(fixture('effect-a.json'))
await runtime.loadEffect(fixture('effect-b.json'))
runtime.advance(1 / 60)

const burstSamples: ParticleProfileSample[] = []
const burstRuntime = new ParticleRuntime({
  maxParticles: 1000,
  maxSubSteps: 1,
  onProfile: sample => burstSamples.push(sample),
  assets: { resolveTexture: () => texture }
})
const coldStart = performance.now()
const [burstA, burstB] = await Promise.all([
  burstRuntime.loadEffect(fixture('burst-a.json')),
  burstRuntime.loadEffect(fixture('burst-b.json'))
])
const coldWallMs = performance.now() - coldStart
const coldBurstSamples = burstSamples.splice(0)
const warmWallSamples: number[] = []
let warmBurstSamples: ParticleProfileSample[] = []
for (let iteration = 0; iteration < 2; iteration++) {
  await Promise.all([burstA.reset(), burstB.reset()])
  burstSamples.splice(0)
}
for (let iteration = 0; iteration < 5; iteration++) {
  const warmStart = performance.now()
  await Promise.all([burstA.reset(), burstB.reset()])
  warmWallSamples.push(performance.now() - warmStart)
  if (iteration === 0) warmBurstSamples = burstSamples.splice(0)
  else burstSamples.splice(0)
}
warmWallSamples.sort((left, right) => left - right)
const warmWallMs = warmWallSamples[Math.floor(warmWallSamples.length / 2)] ?? 0
const sumSpawn = (samples: ParticleProfileSample[]) =>
  samples.reduce((total, sample) => total + sample.spawnMs, 0)
const summarize = (samples: ParticleProfileSample[]) => ({
  spawnMs: sumSpawn(samples),
  renderPreparationMs: samples.reduce(
    (total, sample) => total + (sample.renderPreparationMs ?? 0),
    0
  ),
  expressionPhaseMs: samples.reduce((total, sample) => total + (sample.expressionPhaseMs ?? 0), 0),
  simulationMs: samples.reduce((total, sample) => total + sample.simulationMs, 0),
  batchMs: samples.reduce((total, sample) => total + sample.batchMs, 0),
  molang: samples.reduce((total, sample) => total + (sample.molangEvaluations ?? 0), 0),
  staticMolang: samples.reduce((total, sample) => total + (sample.staticMolangEvaluations ?? 0), 0),
  dynamicMolang: samples.reduce(
    (total, sample) => total + (sample.dynamicMolangEvaluations ?? 0),
    0
  ),
  variableCopies: samples.reduce((total, sample) => total + (sample.variableScopeCopies ?? 0), 0)
})
console.info('[particle-benchmark]', {
  cold: summarize(coldBurstSamples),
  warm: summarize(warmBurstSamples),
  coldSpawned: coldBurstSamples.reduce(
    (total, sample) => total + (sample.spawnedParticles ?? 0),
    0
  ),
  warmSpawned: warmBurstSamples.reduce(
    (total, sample) => total + (sample.spawnedParticles ?? 0),
    0
  ),
  coldWallMs,
  warmWallMs,
  warmWallMinMs: warmWallSamples[0],
  warmWallMaxMs: warmWallSamples.at(-1),
  warmWithin4ms: warmWallMs < 4
})
