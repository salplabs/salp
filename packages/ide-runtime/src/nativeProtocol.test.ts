import { protocolInfoEnvelope } from './test/serviceFixtures'
import { PROTOCOL_VERSION } from '@salpland/protocol'
import { afterEach, beforeEach, expect, it, vi } from 'vite-plus/test'

const invoke = vi.hoisted(() => vi.fn())
vi.mock('@tauri-apps/api/core', async () => ({
  invoke: (await import('./test/serviceFixtures')).framedInvoke((...args) => invoke(...args))
}))

beforeEach(() => {
  vi.resetModules()
  invoke.mockReset()
})

afterEach(() => {
  vi.unstubAllGlobals()
})

it.each(['tauri://localhost', 'http://tauri.localhost', 'https://tauri.localhost'])(
  'skips negotiation for the embedded frontend at %s',
  async url => {
    vi.stubGlobal('location', new URL(url))
    const { ensureNativeProtocol } = await import('./nativeProtocol')
    await ensureNativeProtocol()
    expect(invoke).not.toHaveBeenCalled()
  }
)

it('checks each requested capability against the cached host handshake', async () => {
  vi.stubGlobal('location', new URL('http://127.0.0.1:3000'))
  invoke.mockResolvedValue(
    protocolInfoEnvelope({ protocolVersion: PROTOCOL_VERSION, capabilities: ['search'] })
  )
  const { ensureNativeProtocol } = await import('./nativeProtocol')
  await expect(ensureNativeProtocol(['search'])).resolves.toBeUndefined()
  await expect(ensureNativeProtocol(['world'])).rejects.toMatchObject({ code: 'protocol-mismatch' })
  expect(invoke).toHaveBeenCalledOnce()
  expect(invoke.mock.calls[0]?.[0]).toBe('salp_dispatch')
})

it('rejects a mismatched host before capability-dependent operations', async () => {
  invoke.mockResolvedValue(
    protocolInfoEnvelope({ protocolVersion: 0, capabilities: ['search', 'build'] })
  )
  const { ensureNativeProtocol } = await import('./nativeProtocol')
  await expect(ensureNativeProtocol()).rejects.toMatchObject({ code: 'protocol-mismatch' })
})

it('rejects a previous-version host even when all requested capabilities exist', async () => {
  invoke.mockResolvedValue(
    protocolInfoEnvelope({
      protocolVersion: PROTOCOL_VERSION - 1,
      capabilities: ['build', 'search', 'binary-overlays', 'world']
    })
  )
  const { ensureNativeProtocol } = await import('./nativeProtocol')
  await expect(ensureNativeProtocol(['world'])).rejects.toMatchObject({ code: 'protocol-mismatch' })
  await expect(ensureNativeProtocol(['search'])).rejects.toMatchObject({
    code: 'protocol-mismatch'
  })
  expect(invoke).toHaveBeenCalledOnce()
})

it('allows a fresh negotiation after a transport failure without poisoning later callers', async () => {
  invoke
    .mockRejectedValueOnce({ code: 'internal', message: 'host not ready' })
    .mockResolvedValue(
      protocolInfoEnvelope({ protocolVersion: PROTOCOL_VERSION, capabilities: ['world'] })
    )
  const { ensureNativeProtocol } = await import('./nativeProtocol')
  await expect(ensureNativeProtocol(['world'])).rejects.toMatchObject({ code: 'internal' })
  await expect(ensureNativeProtocol(['world'])).resolves.toBeUndefined()
  await expect(ensureNativeProtocol(['world'])).resolves.toBeUndefined()
  expect(invoke).toHaveBeenCalledTimes(2)
})

it('shares one failed negotiation among concurrent callers and one retry afterward', async () => {
  const { promise, reject } = Promise.withResolvers<never>()
  invoke
    .mockReturnValueOnce(promise)
    .mockResolvedValue(
      protocolInfoEnvelope({ protocolVersion: PROTOCOL_VERSION, capabilities: ['world'] })
    )
  const { ensureNativeProtocol } = await import('./nativeProtocol')
  const first = ensureNativeProtocol(['world'])
  const second = ensureNativeProtocol(['world'])
  const rejected = Promise.allSettled([first, second])
  await vi.waitFor(() => expect(invoke).toHaveBeenCalledOnce())
  reject({ code: 'internal', message: 'host not ready' })
  expect((await rejected).map(result => result.status)).toEqual(['rejected', 'rejected'])
  await Promise.all([ensureNativeProtocol(['world']), ensureNativeProtocol(['world'])])
  expect(invoke).toHaveBeenCalledTimes(2)
})
