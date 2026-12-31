import { beforeEach, expect, it, vi } from 'vite-plus/test'
import { PROTOCOL_VERSION } from '@salplabs/protocol'

const invoke = vi.hoisted(() => vi.fn())
vi.mock('@tauri-apps/api/core', async () => ({
  invoke: (await import('./test/serviceFixtures')).framedInvoke((...args) => invoke(...args))
}))
vi.mock('./runtimeKind', () => ({ detectRuntimeKind: () => 'tauri' }))

beforeEach(() => {
  vi.resetModules()
  invoke.mockReset()
})

function protocolInfo(capabilities: string[] = ['world']) {
  return {
    domain: 'project',
    response: { type: 'protocolInfo', protocolVersion: PROTOCOL_VERSION, capabilities }
  }
}

function worldResponse(response: Record<string, unknown>) {
  return { domain: 'world', response }
}

it('rejects an older host before discovery, sync or deletion dispatch', async () => {
  invoke.mockResolvedValue({
    domain: 'project',
    response: {
      type: 'protocolInfo',
      protocolVersion: PROTOCOL_VERSION - 1,
      capabilities: ['world']
    }
  })
  const worlds = await import('./worldSync')
  await expect(worlds.listNativeWorlds('/tmp/project')).rejects.toMatchObject({
    code: 'protocol-mismatch'
  })
  await expect(
    worlds.executeNativeWorldSync('/tmp/project', {
      direction: 'push',
      worldName: 'demo',
      source: '/tmp/project/worlds/demo',
      destination: '/tmp/minecraftWorlds/demo',
      destinationExists: false,
      backup: true
    })
  ).rejects.toMatchObject({ code: 'protocol-mismatch' })
  await expect(
    worlds.deleteConfiguredWorld('/tmp/project', '/tmp/project/worlds/test')
  ).rejects.toMatchObject({ code: 'protocol-mismatch' })
  expect(invoke.mock.calls.map(([command]) => command)).toEqual(['salp_dispatch'])
})

it('requires the world capability even when the protocol version matches', async () => {
  invoke.mockResolvedValue(protocolInfo(['search']))
  const { listNativeMinecraftWorlds } = await import('./worldSync')
  await expect(listNativeMinecraftWorlds()).rejects.toMatchObject({ code: 'protocol-mismatch' })
  expect(invoke.mock.calls.map(([command]) => command)).toEqual(['salp_dispatch'])
})

it('negotiates once before compatible discovery calls', async () => {
  const listed = { projectWorlds: [], minecraftRoots: [], minecraftWorlds: [] }
  invoke.mockImplementation(async (command, args) => {
    if (command !== 'salp_dispatch') throw new Error(command)
    const req = args.request
    if (req.domain === 'project' && req.request.type === 'protocolInfo') return protocolInfo()
    if (
      req.domain === 'world' &&
      (req.request.type === 'list' || req.request.type === 'listInstalled')
    ) {
      return worldResponse({ type: 'worlds', ...listed })
    }
    throw new Error(JSON.stringify(req))
  })
  const { listNativeWorlds, listNativeMinecraftWorlds } = await import('./worldSync')
  await expect(listNativeWorlds('/tmp/project')).resolves.toEqual(listed)
  await expect(listNativeMinecraftWorlds()).resolves.toEqual(listed)
  expect(invoke.mock.calls.map(([command]) => command)).toEqual([
    'salp_dispatch',
    'salp_dispatch',
    'salp_dispatch'
  ])
  expect(invoke.mock.calls[1]?.[1]).toEqual({
    request: { domain: 'world', request: { type: 'list', projectPath: '/tmp/project' } }
  })
  expect(invoke.mock.calls[2]?.[1]).toEqual({
    request: { domain: 'world', request: { type: 'listInstalled' } }
  })
})

it('lists Minecraft installs and reads and writes machine settings', async () => {
  const installs = [{ edition: 'preview', launcher: 'gdk', comMojang: 'C:/Preview/com.mojang' }]
  const settings = { minecraft: { kind: 'off' }, minecraftPreview: { kind: 'auto' } }
  invoke.mockImplementation(async (command, args) => {
    if (command !== 'salp_dispatch') throw new Error(command)
    const req = args.request
    if (req.domain === 'project' && req.request.type === 'protocolInfo') return protocolInfo()
    if (req.domain === 'world' && req.request.type === 'listMinecraftInstalls')
      return worldResponse({ type: 'minecraftInstalls', installs })
    if (req.domain === 'world' && req.request.type === 'readMachineSettings')
      return worldResponse({ type: 'machineSettings', ...settings })
    if (req.domain === 'world' && req.request.type === 'writeMachineSettings') {
      const { type: _type, ...written } = req.request
      return worldResponse({ type: 'machineSettings', ...written })
    }
    throw new Error(JSON.stringify(req))
  })
  const { listMinecraftInstalls, readMachineSettings, writeMachineSettings } =
    await import('./worldSync')
  await expect(listMinecraftInstalls()).resolves.toEqual(installs)
  await expect(readMachineSettings()).resolves.toEqual(settings)
  const chosen = {
    minecraft: { kind: 'folder', path: '/games/com.mojang' },
    minecraftPreview: { kind: 'off' }
  } as const
  await expect(writeMachineSettings(chosen)).resolves.toEqual(chosen)
  expect(invoke.mock.calls.at(-1)?.[1]).toEqual({
    request: { domain: 'world', request: { type: 'writeMachineSettings', ...chosen } }
  })
})
