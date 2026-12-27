import { afterEach, beforeEach, expect, it, vi } from 'vite-plus/test'
import { createWarmSessions } from './warmSessions'

beforeEach(() => void vi.useFakeTimers())
afterEach(() => void vi.useRealTimers())

const session = () => ({ close: vi.fn() })

it('gives a session back once, and only for the same conversation and settings', async () => {
  const pool = createWarmSessions()
  const one = session()
  pool.keep('ask', 'a', one)
  expect(await pool.take('ask', 'b')).toBeNull()
  expect(await pool.take('ask', 'a')).toBe(one)
  expect(await pool.take('ask', 'a')).toBeNull()
  expect(one.close).not.toHaveBeenCalled()
})

it('closes a session whose conversation goes on with other settings', async () => {
  const pool = createWarmSessions()
  const one = session()
  pool.keep('ask', 'a', one)
  expect(await pool.take('full', 'a')).toBeNull()
  expect(one.close).toHaveBeenCalledOnce()
  expect(await pool.take('ask', 'a')).toBeNull()
})

it('closes sessions that wait too long or are too many', () => {
  const pool = createWarmSessions()
  const all = ['a', 'b', 'c', 'd'].map(id => {
    const one = session()
    pool.keep('ask', id, one)
    return one
  })
  expect(all.map(one => one.close.mock.calls.length)).toEqual([1, 0, 0, 0])
  vi.advanceTimersByTime(10 * 60_000)
  expect(all.map(one => one.close.mock.calls.length)).toEqual([1, 1, 1, 1])
})

it('waits for a session that is starting instead of starting a second one', async () => {
  const pool = createWarmSessions()
  const one = session()
  let ready!: (value: typeof one) => void
  const start = vi.fn(() => new Promise<typeof one>(resolve => (ready = resolve)))
  const first = pool.prepare('ask', null, start)
  void pool.prepare('ask', null, start)
  const taken = pool.take('ask', null)
  ready(one)
  await first
  expect(await taken).toBe(one)
  expect(start).toHaveBeenCalledOnce()
})

it('retires pending sessions and their waiters when the pool closes', async () => {
  const pool = createWarmSessions()
  const old = session()
  const fresh = session()
  let ready!: (value: typeof old) => void
  const job = pool.prepare('ask', null, () => new Promise(resolve => (ready = resolve)))
  const waiting = pool.take('ask', null)
  pool.closeAll()
  const replacement = pool.prepare('ask', null, async () => fresh)
  ready(old)
  await Promise.all([job, replacement])
  expect(old.close).toHaveBeenCalledOnce()
  expect(await waiting).toBeNull()
  expect(await pool.take('ask', null)).toBe(fresh)
})
