import { afterEach, beforeEach, expect, it, vi } from 'vite-plus/test'
import { PROTOCOL_VERSION } from '@salplabs/protocol'
import { protocolInfoEnvelope as protocolInfo } from './test/serviceFixtures'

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
  const adapter = await import('./tauriAdapter')
  const bytes = new Uint8Array()
  const calls = [
    () => adapter.parseNativeMcstructure(bytes),
    () => adapter.createNativeMcstructure({ size: { x: 1, y: 1, z: 1 } }),
    () => adapter.createNativeWorldLevelDat('World', 'void'),
    () => adapter.applyNativeMcstructureEdits(bytes, []),
    () => adapter.openNativeMcstructureSession(bytes)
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
  const { createNativeMcstructure } = await import('./tauriAdapter')
  const options = {
    size: { x: 1, y: 2, z: 3 },
    initialBlock: { name: 'minecraft:stone', states: {}, version: 0 }
  }
  await expect(createNativeMcstructure(options)).resolves.toEqual(new Uint8Array([1, 2, 3]))
  await expect(createNativeMcstructure(options)).resolves.toEqual(new Uint8Array([1, 2, 3]))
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
  const { parseNativeMcstructure } = await import('./tauriAdapter')
  await parseNativeMcstructure(bytes)
  expect(invoke.mock.calls.map(([command]) => command)).toEqual(['salp_dispatch', 'salp_dispatch'])
})
