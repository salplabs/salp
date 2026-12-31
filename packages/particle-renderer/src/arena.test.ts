import { describe, expect, it } from 'vite-plus/test'
import { Quaternion, Vector3 } from '@salplabs/pyrosome/spatial'
import { ParticleArena } from './arena'

describe('ParticleArena', () => {
  it('follows one birth across growth and swap removal without exposing a recycled slot', () => {
    const arena = new ParticleArena(4, 1)
    const a = arena.acquire()!,
      b = arena.acquire()!
    a.id = 4
    b.id = 5
    const view = arena.inspectParticle(5)
    expect(view?.id).toBe(5)
    arena.acquire()
    arena.release(a)
    expect(arena.inspectParticle(5)).toBe(view)
    arena.release(b)
    expect(arena.inspectParticle(5)).toBeUndefined()
    const c = arena.acquire()!
    c.id = 7
    expect(arena.inspectParticle(5)).toBeUndefined()
    expect(arena.inspectParticle(7)?.id).toBe(7)
  })

  it('grows, swap-removes, reuses slots, and keeps the inspection array stable', () => {
    const arena = new ParticleArena(4, 2)
    const inspection = arena.activeParticles
    const first = arena.acquire()!
    const second = arena.acquire()!
    const third = arena.acquire()!

    expect(arena.activeParticles).toBe(inspection)
    expect(arena.activeCount).toBe(3)
    expect(arena.capacity).toBe(4)
    expect(arena.stats.growths).toBe(1)
    expect(arena.stats.poolMisses).toBe(1)

    arena.release(first)
    expect(arena.activeParticles).toBe(inspection)
    expect(arena.activeCount).toBe(2)
    expect(third.activeIndex).toBe(0)
    expect(second.activeIndex).toBe(1)

    const reused = arena.acquire()!
    expect(reused.slot).toBe(first.slot)
    expect(arena.activeCount).toBe(3)
    expect(third.activeIndex).toBe(0)
  })

  it('keeps disjoint aligned columns on a single allocation through odd growth', () => {
    const arena = new ParticleArena(5, 3)
    const a = arena.acquire()!
    a.color.set(0.5, 0.25, 1, 1)
    a.worldQuaternion.set(1, 2, 3, 4)
    a.uvFrame = 42
    a.uvReady = true
    a.previousPlaneValue = 17
    const color = a.color,
      rotation = a.worldQuaternion
    const initial = arena.columns.age.buffer
    for (let i = 1; i < 5; i++) arena.acquire()
    const { columns } = arena
    expect(columns.age.buffer).not.toBe(initial)
    expect(columns.age.buffer.byteLength).toBe(5 * 338)
    let end = 0
    for (const column of Object.values(columns) as ArrayBufferView[]) {
      expect(column.buffer).toBe(columns.age.buffer)
      expect(column.byteOffset).toBe(end)
      end += column.byteLength
    }
    expect(end).toBe(columns.age.buffer.byteLength)
    expect(color.toArray()).toEqual([0.5, 0.25, 1, 1])
    expect(rotation.toArray()).toEqual([1, 2, 3, 4])
    expect(a.uvFrame).toBe(42)
    expect(a.uvReady).toBe(true)
    expect(a.previousPlaneValue).toBe(17)
  })

  it('gives every slot its own spawn rotation', () => {
    const arena = new ParticleArena(4, 2)
    const first = arena.acquire()!
    const second = arena.acquire()!
    const grown = arena.acquire()!

    first.spawnRotation.setFromAxisAngle(new Vector3(0, 1, 0), Math.PI / 2)
    second.spawnRotation.setFromAxisAngle(new Vector3(1, 0, 0), Math.PI / 3)

    expect(first.spawnRotation).not.toBe(second.spawnRotation)
    expect(first.spawnRotation.toArray()).not.toEqual(second.spawnRotation.toArray())
    expect(grown.spawnRotation.toArray()).toEqual(new Quaternion().toArray())
  })

  it('has no growth or pool misses after a warmed burst', () => {
    const arena = new ParticleArena(8, 4)
    const firstBurst = Array.from({ length: 8 }, () => arena.acquire()!)
    firstBurst.forEach(particle => arena.release(particle))
    arena.resetStats()
    Array.from({ length: 8 }, () => arena.acquire()!)

    expect(arena.stats).toEqual({ capacity: 8, growths: 0, poolMisses: 0 })
  })

  it('keeps pooled state and inspection views valid across growth', () => {
    const arena = new ParticleArena(4, 1)
    const first = arena.acquire()!
    first.worldPosition.set(1, 2, 3)
    first.age = 0.25
    const inspection = arena.activeInspections

    arena.acquire()

    expect(first.worldPosition.toArray()).toEqual([1, 2, 3])
    expect(first.age).toBeCloseTo(0.25)
    expect(arena.activeInspections).toBe(inspection)
    expect(inspection[0]!.worldPosition).toBe(first.worldPosition)
  })
})
