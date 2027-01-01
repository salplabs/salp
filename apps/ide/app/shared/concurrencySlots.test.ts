import { describe, expect, it } from 'vitest'
import { createSlots } from './concurrencySlots'

const signal = () => new AbortController().signal

describe('createSlots', () => {
  it('passes a slot on when its waiter aborts after being handed it', async () => {
    const slots = createSlots(1)
    const release = await slots.acquire(signal())
    const leaving = new AbortController()
    const left = slots.acquire(leaving.signal)
    const next = slots.acquire(signal())
    // Newest first: `next` was queued last, so the holder hands it over first.
    release()
    const nextRelease = await next
    // `left` is handed the slot and aborts before it runs.
    nextRelease()
    leaving.abort()
    await expect(left).rejects.toBeDefined()
    // The slot came back: a later caller is not left waiting.
    const later = await slots.acquire(signal())
    expect(slots.running()).toBe(1)
    later()
    expect(slots.running()).toBe(0)
    expect(slots.waiting()).toBe(0)
  })

  it('starts waiters in arrival order when asked, and never above the limit', async () => {
    const slots = createSlots(2, { order: 'oldest' })
    const started: number[] = []
    let peak = 0
    const gates: Array<() => void> = []
    const work = (id: number) =>
      slots.run(async () => {
        started.push(id)
        peak = Math.max(peak, slots.running())
        await new Promise<void>(resolve => gates.push(resolve))
        return id
      }, signal())
    const all = Promise.all([1, 2, 3, 4].map(work))
    await Promise.resolve()
    expect(started).toEqual([1, 2])
    expect(slots.waiting()).toBe(2)
    while (started.length < 4 || gates.length) {
      gates.shift()?.()
      await new Promise(resolve => setTimeout(resolve, 0))
    }
    expect(await all).toEqual([1, 2, 3, 4])
    expect(started).toEqual([1, 2, 3, 4])
    expect(peak).toBe(2)
    expect(slots.running()).toBe(0)
  })

  it('drops a waiter that aborts while queued, and releases a slot once', async () => {
    const slots = createSlots(1)
    const release = await slots.acquire(signal())
    const leaving = new AbortController()
    const left = slots.run(async () => 'ran', leaving.signal)
    expect(slots.waiting()).toBe(1)
    leaving.abort()
    await expect(left).rejects.toBeDefined()
    expect(slots.waiting()).toBe(0)
    release()
    release()
    expect(slots.running()).toBe(0)
    // An already aborted signal never takes a slot.
    await expect(slots.acquire(leaving.signal)).rejects.toBeDefined()
    expect(slots.running()).toBe(0)
  })
})
