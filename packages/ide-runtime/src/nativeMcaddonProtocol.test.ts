import { protocolInfoEnvelope } from './test/serviceFixtures'
import { beforeEach, expect, it, vi } from 'vite-plus/test'
import { PROTOCOL_VERSION } from '@salplabs/protocol'

const allocation = {
  identity: { channel: 'local-' + 'a'.repeat(32), version: [1, 0, 1] },
  authority: 'a'.repeat(32),
  label: 'local',
  project: 'b'.repeat(64),
  authoredVersion: [1, 0, 0],
  sequence: 1,
  sourceDigest: 'c'.repeat(64)
}

const invoke = vi.hoisted(() => vi.fn())
vi.mock('@tauri-apps/api/core', async () => ({
  invoke: (await import('./test/serviceFixtures')).framedInvoke((...args) => invoke(...args))
}))
vi.mock('./runtimeKind', () => ({ detectRuntimeKind: () => 'tauri' }))
beforeEach(() => {
  vi.resetModules()
  invoke.mockReset()
})

it.each([
  ['export', { protocolVersion: PROTOCOL_VERSION - 1, capabilities: ['build'] }],
  ['import', { protocolVersion: PROTOCOL_VERSION - 1, capabilities: ['build'] }],
  ['export', { protocolVersion: PROTOCOL_VERSION, capabilities: ['world'] }],
  ['import', { protocolVersion: PROTOCOL_VERSION, capabilities: ['world'] }]
] as const)('rejects incompatible archive %s hosts before dispatch', async (operation, info) => {
  invoke.mockResolvedValue(protocolInfoEnvelope(info))
  const adapter = await import('./mcaddon')
  const action =
    operation === 'export'
      ? adapter.exportProject({ rootPath: '/project' })
      : adapter.importProjectMcaddon({ rootPath: '/project', bytes: new Uint8Array([1]) })
  await expect(action).rejects.toMatchObject({ code: 'protocol-mismatch' })
  expect(invoke.mock.calls.map(([command]) => command)).toEqual(['salp_dispatch'])
})

const exportedResponse = (archives: Array<{ name: string; bytes: Uint8Array }>) => ({
  domain: 'build',
  response: {
    type: 'exported',
    stats: {},
    exports: [
      {
        archives,
        report: { archives: [], packs: [], largest: [], warnings: [] },
        format: 'mcaddon',
        exportAllocation: allocation
      }
    ]
  }
})

it('carries archive bytes inline in both directions and preserves the visible byte range', async () => {
  invoke.mockImplementation(async (_command, args) => {
    const req = args.request
    if (req.request.type === 'protocolInfo')
      return protocolInfoEnvelope({ protocolVersion: PROTOCOL_VERSION, capabilities: ['build'] })
    return req.domain === 'build'
      ? exportedResponse([{ name: 'Demo.mcaddon', bytes: new Uint8Array([1, 2]) }])
      : { domain: 'fs', response: { type: 'paths', paths: ['BP/entity.json'] } }
  })
  const adapter = await import('./mcaddon')
  const result = await adapter.exportProject({ rootPath: '/project', mode: 'debug' })
  expect(result[0]!.archives).toEqual([{ name: 'Demo.mcaddon', bytes: new Uint8Array([1, 2]) }])
  expect(result[0]!.allocation).toEqual(allocation)
  expect(invoke.mock.calls.map(([command]) => command)).toEqual(['salp_dispatch', 'salp_dispatch'])
  const bytes = new Uint8Array([99, 1, 2, 99]).subarray(1, 3)
  expect(
    await adapter.importProjectMcaddon({ rootPath: '/project', bytes, destination: 'addons' })
  ).toEqual(['BP/entity.json'])
  expect(invoke).toHaveBeenLastCalledWith(
    'salp_dispatch',
    {
      request: {
        domain: 'fs',
        request: {
          type: 'importMcaddon',
          rootPath: '/project',
          destination: 'addons',
          bytes: new Uint8Array([1, 2])
        }
      }
    },
    undefined
  )
})

it('rejects an export without packs', async () => {
  invoke.mockImplementation(async (_command, args) => {
    const req = args.request
    if (req.request.type === 'protocolInfo')
      return protocolInfoEnvelope({ protocolVersion: PROTOCOL_VERSION, capabilities: ['build'] })
    return exportedResponse([])
  })
  const adapter = await import('./mcaddon')
  await expect(adapter.exportProject({ rootPath: '/project' })).rejects.toThrow(
    'no packs to export'
  )
})

it.each(['mctemplate', 'mcworld'] as const)(
  'sends the selected world and format with a %s export',
  async format => {
    invoke.mockImplementation(async (_command, args) => {
      const req = args.request
      if (req.request.type === 'protocolInfo')
        return protocolInfoEnvelope({ protocolVersion: PROTOCOL_VERSION, capabilities: ['build'] })
      return exportedResponse([{ name: `Demo.${format}`, bytes: new Uint8Array([1, 2]) }])
    })
    const adapter = await import('./mcaddon')
    await adapter.exportProject({
      rootPath: '/project',
      format,
      worldPath: '/com.mojang/minecraftWorlds/Demo'
    })
    expect(invoke).toHaveBeenLastCalledWith(
      'salp_dispatch',
      {
        request: {
          domain: 'build',
          request: {
            type: 'export',
            path: '/project',
            format,
            worldPath: '/com.mojang/minecraftWorlds/Demo'
          }
        }
      },
      undefined
    )
  }
)
