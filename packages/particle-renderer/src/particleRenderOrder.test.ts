import { expect, it } from 'vite-plus/test'
import { Vector3 } from '@salpland/scene'
import { ParticleArena } from './arena'
import { ParticleRenderOrder } from './particleRenderOrder'

function shift(v: { x: number; y: number; z: number }, s: number) {
  v.x += s
  v.y += s
  v.z += s
}
const camera = new Vector3(20, -10, 30)

function expectParity(order: ParticleRenderOrder, arena: ParticleArena) {
  const expected = [...arena.activeParticles].sort(
    (left, right) =>
      right.worldPosition.distanceToSquared(camera) - left.worldPosition.distanceToSquared(camera)
  )
  const { slots, worldPosition } = arena.columns
  expect(Array.from(slots.subarray(0, arena.activeCount))).toEqual(
    arena.activeParticles.map(p => p.slot)
  )
  const indices = order.indices(arena.activeCount, arena.capacity, camera, worldPosition, slots)
  expect(Array.from(indices.subarray(0, arena.activeCount), i => slots[i])).toEqual(
    expected.map(p => p.slot)
  )
}

it('matches stable camera-distance sorting through coherent frames, jumps, ties and slot churn', () => {
  const arena = new ParticleArena(2048, 128)
  const order = new ParticleRenderOrder()
  let seed = 731
  const random = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 2 ** 32
  for (let index = 0; index < 512; index++)
    arena.acquire()!.worldPosition.set(random() * 100, random() * 100, random() * 100)
  expectParity(order, arena)
  for (let frame = 0; frame < 80; frame++) {
    for (const particle of arena.activeParticles)
      shift(particle.worldPosition, (random() - 0.5) * (frame % 10 === 0 ? 100 : 0.02))
    if (frame % 3 === 0) {
      for (let index = 0; index < 8; index++)
        arena.release(arena.activeParticles[Math.floor(random() * arena.activeCount)]!)
      for (let index = 0; index < 5; index++)
        arena.acquire()!.worldPosition.set(random() * 100, random() * 100, random() * 100)
    }
    if (frame % 5 === 0) {
      for (let index = 0; index < 80; index++)
        arena.activeParticles[index]!.worldPosition.set(1, 1, 1)
    }
    shift(camera, random() - 0.5)
    expectParity(order, arena)
  }
  arena.clear()
  expectParity(order, arena)
  for (let index = 0; index < 16; index++)
    arena.acquire()!.worldPosition.set(random(), random(), random())
  expectParity(order, arena)
  for (let index = 0; index < 700; index++)
    arena.acquire()!.worldPosition.set(random(), random(), random())
  expectParity(order, arena)
})

it('preserves the original stable comparator for nonfinite positions', () => {
  const arena = new ParticleArena(128, 128)
  const order = new ParticleRenderOrder()
  for (let index = 0; index < 100; index++) arena.acquire()!.worldPosition.set(index, 0, 0)
  expectParity(order, arena)
  arena.activeParticles[5]!.worldPosition.x = Infinity
  arena.activeParticles[50]!.worldPosition.x = NaN
  expectParity(order, arena)
  arena.activeParticles[5]!.worldPosition.x = 10
  arena.activeParticles[50]!.worldPosition.x = 10
  expectParity(order, arena)
})

it('orders large changing columns exactly through quantization collisions and equal keys', () => {
  const arena = new ParticleArena(4096, 4096)
  const order = new ParticleRenderOrder()
  for (let i = 0; i < 4096; i++) arena.acquire()!.worldPosition.set(i % 7, i % 31, i % 17)
  for (const spread of [1, 1e15, 0]) {
    arena.activeParticles[4000]!.worldPosition.x = spread
    expectParity(order, arena)
  }
})

it('does not narrow an active index when a batch grows past 65536', () => {
  const n = 65537
  const slots = Uint32Array.from({ length: n }, (_, i) => i)
  const positions = new Float64Array(n * 3)
  positions[(n - 1) * 3] = 999
  const order = new ParticleRenderOrder()
  order.indices(n - 1, n - 1, camera, positions, slots)
  const result = order.indices(n, n, camera, positions, slots)
  expect(result[0]).toBe(n - 1)
  expect(result.slice(1).every((p, i) => p === i)).toBe(true)
})
