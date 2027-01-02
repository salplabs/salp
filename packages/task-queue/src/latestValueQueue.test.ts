import { describe, expect, it, vi } from 'vite-plus/test'
import { createLatestValueQueue } from './latestValueQueue'

describe('createLatestValueQueue', () => {
  it('coalesces values pushed before the first drain starts', async () => {
    const seen: number[] = []
    const queue = createLatestValueQueue((value: number) => {
      seen.push(value)
    })

    const pending = queue.push(1)
    queue.push(2)
    await pending

    expect(seen).toEqual([2])
    expect(queue.idle).toBe(true)
  })

  it('serializes active work and coalesces pending values', async () => {
    let releaseFirst: (() => void) | undefined
    const seen: number[] = []
    const queue = createLatestValueQueue(async (value: number) => {
      seen.push(value)
      if (value === 1) {
        await new Promise<void>(resolve => {
          releaseFirst = resolve
        })
      }
    })

    const first = queue.push(1)
    await vi.waitFor(() => expect(seen).toEqual([1]))
    queue.push(2)
    queue.push(3)
    releaseFirst?.()
    await first
    await queue.flush()

    expect(seen).toEqual([1, 3])
    expect(queue.idle).toBe(true)
  })

  it('discards pending values after disposal', async () => {
    let release: (() => void) | undefined
    const seen: number[] = []
    const queue = createLatestValueQueue(async (value: number) => {
      seen.push(value)
      await new Promise<void>(resolve => {
        release = resolve
      })
    })

    const pending = queue.push(1)
    await vi.waitFor(() => expect(seen).toEqual([1]))
    queue.push(2)
    queue.dispose()
    release?.()
    await pending
    expect(seen).toEqual([1])
  })
})

it('does not strand a push at the completion microtask boundary', async () => {
  const seen: number[] = []
  const queue = createLatestValueQueue((value: number) => {
    seen.push(value)
  })
  const first = queue.push(1)
  await Promise.resolve()
  await Promise.resolve()
  const second = queue.push(2)
  await Promise.all([first, second, queue.flush()])
  expect(seen).toEqual([1, 2])
  expect(queue.idle).toBe(true)
})

it('reports failure for the batch and accepts subsequent work', async () => {
  const seen: number[] = []
  const queue = createLatestValueQueue((value: number) => {
    if (value === 1) throw new Error('failed')
    seen.push(value)
  })
  await expect(queue.push(1)).rejects.toThrow('failed')
  await queue.push(2)
  expect(seen).toEqual([2])
  expect(queue.idle).toBe(true)
})

it('goes on with the newest waiting value after a failure', async () => {
  let fail: (() => void) | undefined
  const seen: number[] = []
  const queue = createLatestValueQueue(async (value: number) => {
    seen.push(value)
    if (value === 1)
      await new Promise<void>((_, reject) => {
        fail = () => reject(new Error('failed'))
      })
  })
  const first = queue.push(1)
  await vi.waitFor(() => expect(seen).toEqual([1]))
  const waiting = queue.push(2)
  fail?.()
  await Promise.all([first, waiting])
  expect(seen).toEqual([1, 2])
  expect(queue.idle).toBe(true)
})

it('accepts undefined as the newest waiting value', async () => {
  const seen: (number | undefined)[] = []
  const queue = createLatestValueQueue((value: number | undefined) => {
    seen.push(value)
  })
  const pending = queue.push(1)
  await queue.push(undefined)
  await pending
  expect(seen).toEqual([undefined])
})
