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
it('reads the retained native build graph without running a build', async () => {
  invoke.mockImplementation(async (_command, { request }) => {
    const type = request.request.type
    if (type === 'protocolInfo')
      return protocolInfoEnvelope({
        protocolVersion: PROTOCOL_VERSION,
        capabilities: ['build', 'search', 'binary-overlays']
      })
    if (type === 'openSession')
      return { domain: 'build', response: { type: 'sessionOpened', sessionId: 'native-graph' } }
    if (type === 'dependencyGraph')
      return {
        domain: 'build',
        response: {
          type,
          built: true,
          current: true,
          nodes: [{ path: 'BP/entity.json', imports: ['BP/base.json'] }]
        }
      }
    return { domain: 'build', response: { type: 'empty' } }
  })
  const { openNativeProjectSession } = await import('./tauriAdapter')
  const session = await openNativeProjectSession('/project')
  await expect(session.dependencyGraph!()).resolves.toMatchObject({
    current: true,
    nodes: [{ path: 'BP/entity.json', imports: ['BP/base.json'] }]
  })
  expect(invoke).toHaveBeenLastCalledWith(
    'salp_dispatch',
    {
      request: { domain: 'build', request: { type: 'dependencyGraph', sessionId: 'native-graph' } }
    },
    undefined
  )
  expect(invoke.mock.calls.some(([, args]) => args.request.request.type === 'buildSession')).toBe(
    false
  )
  await session.dispose()
  await expect(session.dependencyGraph!()).rejects.toMatchObject({ code: 'closed' })
})
