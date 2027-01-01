import { afterEach, expect, it, vi } from 'vite-plus/test'
import { toStructureCreateRequest } from './structureRequests'

const ports = vi.hoisted(() => ({ invoke: vi.fn(), create: vi.fn() }))
vi.mock('./nativeProtocol', () => ({ ensureNativeProtocol: vi.fn() }))
vi.mock('@tauri-apps/api/core', async () => ({
  invoke: (await import('./test/serviceFixtures')).framedInvoke((...args) => ports.invoke(...args))
}))
vi.mock('@salplabs/salp-wasm/bedrock-data', () => ({ default: 'https://example.test/bedrock.bin' }))
vi.mock('./languageOps', async () => ({
  ...(await vi.importActual<typeof import('./languageOps')>('./languageOps')),
  languageService: () => ({ request: ports.create })
}))
import { installRuntimeKind, resetRuntimeKindForTests } from './runtimeKind'
import { createMcstructure } from './mcstructure'

afterEach(() => {
  resetRuntimeKindForTests()
  vi.resetAllMocks()
  vi.unstubAllGlobals()
})

const options = {
  size: { x: 2, y: 3, z: 4 },
  initialBlock: {
    name: 'minecraft:stone',
    states: { waterlogged_bit: false, facing_direction: 2 },
    version: 18168865
  }
}

it('converts named axes without changing primitive block states or mutating the form', () => {
  const before = structuredClone(options)
  expect(toStructureCreateRequest(options)).toEqual({
    size: [2, 3, 4],
    initialBlock: options.initialBlock
  })
  expect(options).toEqual(before)
})

it('sends the same generated creation request through native and browser adapters', async () => {
  ports.invoke.mockResolvedValue({
    domain: 'world',
    response: { type: 'structureBytes', contents: new Uint8Array([1, 2, 3]) }
  })
  ports.create.mockResolvedValue({ contents: new Uint8Array([1, 2, 3]) })
  installRuntimeKind('tauri')
  await expect(createMcstructure(options)).resolves.toEqual(new Uint8Array([1, 2, 3]))
  resetRuntimeKindForTests()
  await expect(createMcstructure(options)).resolves.toEqual(new Uint8Array([1, 2, 3]))
  expect(ports.invoke).toHaveBeenCalledOnce()
  expect(ports.invoke.mock.calls[0]?.slice(0, 2)).toEqual([
    'salp_dispatch',
    {
      request: {
        domain: 'world',
        request: { type: 'createStructure', ...toStructureCreateRequest(options) }
      }
    }
  ])
  expect(ports.create).toHaveBeenCalledWith({
    domain: 'world',
    request: { type: 'createStructure', ...toStructureCreateRequest(options) }
  })
})
