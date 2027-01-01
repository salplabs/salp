import { describe, expect, it, vi } from 'vite-plus/test'
import { CoalescingTask } from './coalescingTask'

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((yes, no) => {
    resolve = yes
    reject = no
  })
  return { promise, resolve, reject }
}

describe('CoalescingTask', () => {
  it('accepts a new request in the completion microtask', async () => {
    let count = 0
    const task = new CoalescingTask(async () => ++count)
    expect(await task.request().then(() => task.request())).toBe(2)
    await task.close()
  })
  it('runs the latest request after active work and coalesces pending callers', async () => {
    const first = deferred<number>()
    const execute = vi
      .fn()
      .mockImplementationOnce(() => first.promise)
      .mockResolvedValue(2)
    const task = new CoalescingTask<number>(execute)
    const a = task.request()
    await Promise.resolve()
    const b = task.request()
    const c = task.request()
    first.resolve(1)
    expect(await Promise.all([a, b, c])).toEqual([1, 2, 2])
    expect(execute).toHaveBeenCalledTimes(2)
    await task.close()
  })

  it('continues pending work after a failed operation', async () => {
    const first = deferred<number>()
    const task = new CoalescingTask(
      vi
        .fn()
        .mockImplementationOnce(() => first.promise)
        .mockResolvedValue(2)
    )
    const a = task.request()
    const failed = expect(a).rejects.toThrow('failed')
    await Promise.resolve()
    const b = task.request()
    first.reject(new Error('failed'))
    await failed
    expect(await b).toBe(2)
    await task.close()
  })

  it('close rejects pending work but awaits an active operation', async () => {
    const active = deferred<number>()
    const execute = vi.fn(() => active.promise)
    const task = new CoalescingTask(execute)
    const a = task.request()
    await Promise.resolve()
    const b = task.request()
    const cancelled = expect(b).rejects.toThrow('cancelled')
    let closed = false
    const closing = task.close().then(() => {
      closed = true
    })
    await cancelled
    expect(closed).toBe(false)
    active.resolve(1)
    await a
    await closing
    expect(execute).toHaveBeenCalledTimes(1)
    await expect(task.request()).rejects.toThrow('closed')
  })
})

it('cancels a waiting batch and accepts another before the active build finishes', async () => {
  const first = deferred<number>()
  const task = new CoalescingTask(vi.fn().mockReturnValueOnce(first.promise).mockResolvedValue(3))
  const active = task.request()
  await Promise.resolve()
  const a = task.request()
  const b = task.request()
  task.cancelPending()
  const next = task.request()
  await Promise.all([
    expect(a).rejects.toThrow('cancelled'),
    expect(b).rejects.toThrow('cancelled')
  ])
  first.resolve(1)
  expect(await active).toBe(1)
  expect(await next).toBe(3)
  await task.close()
})
