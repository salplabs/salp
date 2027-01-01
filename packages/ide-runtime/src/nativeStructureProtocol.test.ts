import { afterEach, beforeEach, expect, it, vi } from 'vite-plus/test'
import { PROTOCOL_VERSION } from '@salplabs/protocol'
import { protocolInfoEnvelope as protocolInfo } from './test/serviceFixtures'

import { createWorld } from './worldCreation'
vi.mock('./runtimeKind', () => ({ detectRuntimeKind: () => 'tauri' }))
const invoke = vi.hoisted(() => vi.fn())
vi.mock('@tauri-apps/api/core', async () => ({
  invoke: (await import('./test/serviceFixtures')).framedInvoke((...args) => invoke(...args))
}))

beforeEach(() => {
  vi.resetModules()
  invoke.mockReset()
})

afterEach(() => vi.unstubAllGlobals())

it.each([
  { protocolVersion: PROTOCOL_VERSION - 1, capabilities: ['world'] },
  { protocolVersion: PROTOCOL_VERSION, capabilities: ['search'] }
])('rejects incompatible structure hosts before any world command: %j', async info => {
  invoke.mockResolvedValue(protocolInfo(info))
  const adapter = await import('./mcstructure')
  const bytes = new Uint8Array()
  const calls = [
    () => adapter.parseMcstructure(bytes),
    () => adapter.createMcstructure({ size: { x: 1, y: 1, z: 1 } }),
    () =>
      createWorld(
        {
          exists: async () => false,
          createDirectory: vi.fn(),
          writeText: vi.fn(),
          writeBytes: vi.fn()
        },
        {
          directory: 'worlds',
          name: 'World',
          generator: 'void'
        }
      ),
    () => adapter.applyMcstructureEdits(bytes, []),
    () => adapter.openMcstructureSession(bytes)
  ]
  for (const call of calls)
    await expect(call()).rejects.toMatchObject({ code: 'protocol-mismatch' })
  expect(invoke.mock.calls.map(([command]) => command)).toEqual(['salp_dispatch'])
})

it('negotiates once and sends the complete generated creation envelope to a compatible host', async () => {
  invoke.mockImplementation(async (command, args) => {
    if (command !== 'salp_dispatch') throw new Error(command)
    const req = args.request
    if (req.domain === 'project' && req.request.type === 'protocolInfo') {
      return protocolInfo({ protocolVersion: PROTOCOL_VERSION, capabilities: ['world'] })
    }
    if (req.domain === 'world' && req.request.type === 'createStructure') {
      return {
        domain: 'world',
        response: { type: 'structureBytes', contents: new Uint8Array([1, 2, 3]) }
      }
    }
    throw new Error(JSON.stringify(req))
  })
  const { createMcstructure } = await import('./mcstructure')
  const options = {
    size: { x: 1, y: 2, z: 3 },
    initialBlock: { name: 'minecraft:stone', states: {}, version: 0 }
  }
  await expect(createMcstructure(options)).resolves.toEqual(new Uint8Array([1, 2, 3]))
  await expect(createMcstructure(options)).resolves.toEqual(new Uint8Array([1, 2, 3]))
  expect(invoke.mock.calls.map(([command]) => command)).toEqual([
    'salp_dispatch',
    'salp_dispatch',
    'salp_dispatch'
  ])
  expect(invoke.mock.calls[1]?.[1]).toEqual({
    request: {
      domain: 'world',
      request: { type: 'createStructure', size: [1, 2, 3], initialBlock: options.initialBlock }
    }
  })
})

it('sends raw structure bytes inline only after protocol negotiation', async () => {
  const bytes = new Uint8Array([0, 0xff, 0x80])
  invoke.mockImplementation(async (_command, args) => {
    const req = args.request
    if (req.domain === 'project')
      return protocolInfo({ protocolVersion: PROTOCOL_VERSION, capabilities: ['world'] })
    expect(req.request).toEqual({ type: 'parseStructure', contents: bytes })
    return {
      domain: 'world',
      response: {
        type: 'structure',
        size: { x: 1, y: 1, z: 1 },
        palette: [],
        quads: [],
        pickBlocks: []
      }
    }
  })
  const { parseMcstructure } = await import('./mcstructure')
  await parseMcstructure(bytes)
  expect(invoke.mock.calls.map(([command]) => command)).toEqual(['salp_dispatch', 'salp_dispatch'])
})
