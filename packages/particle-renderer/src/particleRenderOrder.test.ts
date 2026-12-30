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
  expect(
    order.sort(arena.activeParticles, arena.capacity, camera).map(particle => particle.slot)
  ).toEqual(expected.map(particle => particle.slot))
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
    const active = arena.activeParticles
    expect(order.sort(active, arena.capacity, camera, arena.columns.worldPosition)).toEqual(
      [...active].sort(
        (a, b) =>
          b.worldPosition.distanceToSquared(camera) - a.worldPosition.distanceToSquared(camera)
      )
    )
  }
})

it('does not narrow an active index when a batch grows past 65536', () => {
  const n = 65537
  const active = Array.from({ length: n }, (_, i) => ({
    slot: i,
    activeIndex: i
  })) as ParticleArena['activeParticles']
  const positions = new Float64Array(n * 3)
  positions[(n - 1) * 3] = 999
  const order = new ParticleRenderOrder()
  order.sort(active.slice(0, n - 1), n - 1, camera, positions)
  const result = order.sort(active, n, camera, positions)
  expect(result[0]).toBe(active[n - 1])
  expect(result.slice(1).every((p, i) => p === active[i])).toBe(true)
})
