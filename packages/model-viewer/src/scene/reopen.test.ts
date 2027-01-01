import { afterEach, beforeEach, expect, it, vi } from 'vite-plus/test'
import { reopen } from './reopen'

beforeEach(() => void vi.useFakeTimers())
afterEach(() => void vi.useRealTimers())

it('tries again until the graphics driver is back', async () => {
  const open = vi
    .fn<() => Promise<string>>()
    .mockRejectedValueOnce(new Error('no device'))
    .mockRejectedValueOnce(new Error('no device'))
    .mockResolvedValue('view')
  const opened = reopen(open, () => false)
  await vi.advanceTimersByTimeAsync(1500)
  expect(await opened).toBe('view')
  expect(open).toHaveBeenCalledTimes(3)
})
it('gives up after some seconds, and at once when the view closes', async () => {
  const open = vi.fn(() => Promise.reject(new Error('no device')))
  const failed = expect(reopen(open, () => false)).rejects.toThrow('no device')
  await vi.advanceTimersByTimeAsync(10_000)
  await failed
  let closed = false
  const closing = reopen(open, () => closed)
  closed = true
  await vi.advanceTimersByTimeAsync(500)
  expect(await closing).toBeNull()
})
