import { expect, it } from 'vite-plus/test'
import { untilAborted } from './untilAborted'

it('settles with the work unless the signal aborts first', async () => {
  const { signal } = new AbortController()
  await expect(untilAborted(Promise.resolve(1), signal)).resolves.toBe(1)
  await expect(untilAborted(Promise.reject(new Error('failed')), signal)).rejects.toThrow('failed')
  await expect(untilAborted(Promise.resolve(2), undefined)).resolves.toBe(2)
})

it('stops waiting for work that never settles', async () => {
  const controller = new AbortController()
  const waiting = untilAborted(new Promise(() => {}), controller.signal)
  const reason = new Error('superseded')
  controller.abort(reason)
  await expect(waiting).rejects.toBe(reason)
  await expect(untilAborted(new Promise(() => {}), controller.signal)).rejects.toBe(reason)
})
