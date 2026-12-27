import { protocolInfoEnvelope } from './test/serviceFixtures'
import { beforeEach, expect, it, vi } from 'vite-plus/test'
import { PROTOCOL_VERSION } from '@salpland/protocol'
const ports = vi.hoisted(() => ({ invoke: vi.fn() }))
vi.mock('@tauri-apps/api/core', async () => ({
  invoke: (await import('./test/serviceFixtures')).framedInvoke((...args) => ports.invoke(...args))
}))
vi.mock('./runtimeKind', () => ({ detectRuntimeKind: () => 'tauri' }))
beforeEach(() => {
  vi.resetModules()
  ports.invoke.mockReset()
})
it('rejects an incompatible native parser before dispatch', async () => {
  ports.invoke.mockResolvedValue(
    protocolInfoEnvelope({ protocolVersion: PROTOCOL_VERSION - 1, capabilities: ['build'] })
  )
  const { parseIdeProjectConfig } = await import('./projectConfig')
  await expect(parseIdeProjectConfig('{}')).rejects.toMatchObject({ code: 'protocol-mismatch' })
  expect(ports.invoke.mock.calls.map(([command]) => command)).toEqual(['salp_dispatch'])
})
it('retains shared soft-config metadata without coercing or renaming it', async () => {
  const snapshot = {
    packs: { behaviorPack: 'BP' },
    experimentalGameplay: { holidayCreatorFeatures: false },
    authors: ['Salp', { name: 'Team', logo: null }],
    bdsProject: false
  }
  ports.invoke.mockImplementation(async (_command, args) =>
    args.request.request.type === 'protocolInfo'
      ? protocolInfoEnvelope({ protocolVersion: PROTOCOL_VERSION, capabilities: ['build'] })
      : { domain: 'project', response: { type: 'config', ...snapshot } }
  )
  const { parseIdeProjectConfig } = await import('./projectConfig')
  expect(await parseIdeProjectConfig('{}')).toMatchObject(snapshot)
})
