import { Group, Quaternion, Vector3 } from '@salpland/scene'
import { describe, expect, it } from 'vite-plus/test'
import { ParticleRuntime } from '../runtime'
import type { ParticleAttachment } from '../types'

const COLUMNS = [
  'localPosition',
  'worldPosition',
  // The original golden stream included previousWorldPosition, identical
  // at birth. Preserve its bytes without keeping a second runtime column.
  'worldPosition',
  'localVelocity',
  'worldVelocity',
  'inheritedVelocity',
  'inheritedLocalVelocity'
] as const

type Case = {
  name: string
  shape: Record<string, unknown>
  attachment?: () => ParticleAttachment
  eventPosition?: [number, number, number]
  extra?: Record<string, unknown>
}

function transformed(mode?: 'locator'): ParticleAttachment {
  const group = new Group()
  group.position.set(3, -2, 5)
  group.quaternion.setFromAxisAngle(new Vector3(0.3, 1, -0.2).normalize(), 0.9)
  group.scale.set(1.5, 1.5, 1.5)
  group.updateWorldMatrix(true, false)
  return { transform: group, mode, velocity: [1, 2, -3] }
}

const cases: Case[] = [
  { name: 'point', shape: { 'minecraft:emitter_shape_point': { direction: [0, 1, 0] } } },
  {
    name: 'box surface inwards',
    shape: {
      'minecraft:emitter_shape_box': {
        half_dimensions: [2, 1, 3],
        surface_only: true,
        direction: 'inwards'
      }
    }
  },
  {
    name: 'sphere outwards',
    shape: { 'minecraft:emitter_shape_sphere': { radius: 2, direction: 'outwards' } }
  },
  {
    name: 'disc up-normal',
    shape: {
      'minecraft:emitter_shape_disc': {
        radius: 2,
        plane_normal: [0, 1, 0],
        direction: 'outwards'
      }
    }
  },
  {
    name: 'disc tilted normal',
    shape: {
      'minecraft:emitter_shape_disc': {
        radius: 2,
        plane_normal: [1, 0.5, -0.25],
        direction: 'outwards'
      }
    }
  },
  {
    name: 'disc near-vertical normal',
    shape: { 'minecraft:emitter_shape_disc': { radius: 1, plane_normal: [0.05, 0.995, 0.1] } }
  },
  {
    name: 'sphere on rotated actor with velocity and event position',
    shape: { 'minecraft:emitter_shape_sphere': { radius: 2, direction: 'outwards' } },
    attachment: () => transformed(),
    eventPosition: [4, 5, 6],
    extra: { 'minecraft:emitter_local_space': { position: true, velocity: true } }
  },
  {
    name: 'box on locator with velocity',
    shape: { 'minecraft:emitter_shape_box': { half_dimensions: [1, 2, 3], direction: 'outwards' } },
    attachment: () => transformed('locator'),
    extra: { 'minecraft:emitter_local_space': { velocity: true } }
  },
  {
    name: 'disc zero normal',
    shape: { 'minecraft:emitter_shape_disc': { radius: 1, plane_normal: [0, 0, 0] } }
  },
  {
    name: 'zero direction',
    shape: { 'minecraft:emitter_shape_point': { direction: [0, 0, 0] } }
  },
  {
    name: 'direction below normalize threshold',
    shape: { 'minecraft:emitter_shape_point': { direction: [5e-5, 0, -5e-5] } }
  },
  {
    name: 'local-space locator with velocity',
    shape: { 'minecraft:emitter_shape_sphere': { radius: 1, direction: 'outwards' } },
    attachment: () => transformed('locator'),
    eventPosition: [-1, 2, 0.5],
    extra: { 'minecraft:emitter_local_space': { position: true, velocity: true } }
  },
  {
    name: 'explicit velocity vector',
    shape: { 'minecraft:emitter_shape_sphere': { radius: 1 } },
    extra: { 'minecraft:particle_initial_speed': [1, 'math.random(0, 2)', -3] }
  }
]

async function spawnHash({ shape, attachment, eventPosition, extra }: Case) {
  const runtime = new ParticleRuntime({ maxParticles: 64, maxSubSteps: 1 })
  const instance = await runtime.loadEffect(
    {
      path: 'spawn-golden.json',
      source: {
        particle_effect: {
          description: { identifier: 'spawn:golden', basic_render_parameters: {} },
          components: {
            'minecraft:emitter_rate_instant': { num_particles: 32 },
            'minecraft:emitter_lifetime_once': { active_time: 10 },
            'minecraft:particle_lifetime_expression': { max_lifetime: 100 },
            'minecraft:particle_initial_speed': 'math.random(0.5, 2)',
            ...shape,
            ...extra
          }
        }
      }
    },
    { attachment: attachment?.(), eventPosition }
  )
  await instance.reset()
  const { arena } = instance
  // FNV-1a over the exact IEEE-754 bits of every column value.
  let hash = 0x811c9dc5
  const activeCount = arena.activeCount
  for (let index = 0; index < activeCount; index++) {
    const offset = arena.activeParticles[index]!.slot * 3
    for (const column of COLUMNS) {
      const words = new Uint32Array(arena.columns[column]!.slice(offset, offset + 3).buffer)
      for (const word of words) hash = Math.imul(hash ^ word, 0x01000193) >>> 0
    }
  }
  runtime.dispose()
  return { count: activeCount, hash }
}

// Recorded from the Vector3/toArray implementation before the scalar rewrite.
const GOLDEN: Record<string, number> = {
  point: 2481131677,
  'box surface inwards': 2075844713,
  'sphere outwards': 3473012299,
  'disc up-normal': 2037736569,
  'disc tilted normal': 1411567738,
  'disc near-vertical normal': 4285161007,
  'sphere on rotated actor with velocity and event position': 2138913696,
  'box on locator with velocity': 4088799894,
  'disc zero normal': 607940293,
  'zero direction': 607940293,
  'direction below normalize threshold': 2915034237,
  'local-space locator with velocity': 2736324363,
  'explicit velocity vector': 1778445759
}

describe('particle spawn scalar writes', () => {
  for (const spawnCase of cases)
    it(`keeps spawn output and random order identical: ${spawnCase.name}`, async () => {
      const first = await spawnHash(spawnCase)
      expect(first.count, spawnCase.name).toBe(32)
      expect((await spawnHash(spawnCase)).hash).toBe(first.hash)
      expect(first.hash).toBe(GOLDEN[spawnCase.name])
    })

  it('matches Three.js math for the world transform', async () => {
    const attachment = transformed()
    const runtime = new ParticleRuntime({ maxParticles: 4, maxSubSteps: 1 })
    const instance = await runtime.loadEffect(
      {
        path: 'spawn-transform.json',
        source: {
          particle_effect: {
            components: {
              'minecraft:emitter_rate_instant': { num_particles: 1 },
              'minecraft:emitter_shape_point': { offset: [1, 2, 3] },
              'minecraft:particle_initial_speed': [0, 4, 0]
            }
          }
        }
      },
      { attachment }
    )
    await instance.reset()
    const matrix = (attachment.transform as Group).matrixWorld
    const rotation = new Quaternion().setFromRotationMatrix(matrix)
    const expectedPosition = new Vector3(16, 32, 48).applyMatrix4(matrix)
    const expectedVelocity = new Vector3(0, 64, 0).applyQuaternion(rotation)
    const particle = instance.particles[0]!
    expect(particle.localPosition.toArray()).toEqual([16, 32, 48])
    expect(particle.localVelocity.toArray()).toEqual([0, 64, 0])
    expect(particle.worldVelocity.x).toBeCloseTo(expectedVelocity.x, 9)
    expect(particle.worldVelocity.y).toBeCloseTo(expectedVelocity.y, 9)
    expect(particle.worldVelocity.z).toBeCloseTo(expectedVelocity.z, 9)
    expect(particle.worldPosition.x).toBeCloseTo(expectedPosition.x, 9)
    expect(particle.worldPosition.y).toBeCloseTo(expectedPosition.y, 9)
    expect(particle.worldPosition.z).toBeCloseTo(expectedPosition.z, 9)
    runtime.dispose()
  })
})
