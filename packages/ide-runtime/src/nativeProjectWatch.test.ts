import { beforeEach, expect, it, vi } from 'vite-plus/test'
import { PROTOCOL_VERSION } from '@salpland/protocol'
import { protocolInfoEnvelope } from './test/serviceFixtures'
const invoke = vi.hoisted(() => vi.fn())
vi.mock('@tauri-apps/api/core', async () => ({
  invoke: (await import('./test/serviceFixtures')).framedInvoke((...args) => invoke(...args))
}))
beforeEach(() => {
  vi.resetModules()
  invoke.mockReset()
})

it('tracks changes only while it hears of file events', async () => {
  const waiting: Array<{ resolve: (value: unknown) => void; reject: (error: unknown) => void }> = []
  const requests: Array<{ type: string; tracked?: boolean; full?: boolean; enabled?: boolean }> = []
  invoke.mockImplementation(async (_command, { request }) => {
    const { type } = request.request
    if (type === 'protocolInfo')
      return protocolInfoEnvelope({
        protocolVersion: PROTOCOL_VERSION,
        capabilities: ['build', 'search', 'binary-overlays']
      })
    requests.push(request.request)
    if (type === 'openSession')
      return { domain: 'build', response: { type: 'sessionOpened', sessionId: 'native' } }
    if (type === 'nextChanges')
      return new Promise((resolve, reject) => waiting.push({ resolve, reject }))
    if (type === 'buildSession') return { domain: 'build', response: { type: 'stats' } }
    return { domain: 'build', response: { type: 'empty' } }
  })
  const report = (changed: string[]) =>
    waiting
      .shift()!
      .resolve({ domain: 'build', response: { type: 'sourceDelta', revision: 1, changed } })
  const built = async () => {
    await session.build(undefined, { tracked: true })
    return requests.filter(request => request.type === 'buildSession').at(-1)!.tracked
  }
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
  const { openNativeProjectSession } = await import('./tauriAdapter')
  const session = await openNativeProjectSession('/project', { savedOnly: true })
  expect(await built()).toBe(false)

  const changed = vi.fn()
  const stop = await session.watch!(changed)
  expect(await built()).toBe(true)
  await vi.waitFor(() => expect(waiting).toHaveLength(1))
  report([])
  await vi.waitFor(() => expect(waiting).toHaveLength(1))
  expect(changed).not.toHaveBeenCalled()
  report(['BP/a.json'])
  await vi.waitFor(() => expect(changed).toHaveBeenCalledTimes(1))
  stop()
  expect(await built()).toBe(false)

  // A full build goes to the host as such.
  await session.build(undefined, { full: true })
  expect(requests.at(-1)).toMatchObject({ type: 'buildSession', full: true })

  // Without events the session can't know what changed.
  await session.watch!(changed)
  expect(await built()).toBe(true)
  await vi.waitFor(() => expect(waiting).toHaveLength(2))
  waiting.pop()!.reject(new Error('watcher stopped'))
  await vi.waitFor(() => expect(warn).toHaveBeenCalled())
  expect(await built()).toBe(false)
  expect(requests.flatMap(({ enabled }) => enabled ?? [])).toEqual([true, false, true])
  await session.dispose()
  warn.mockRestore()
})
