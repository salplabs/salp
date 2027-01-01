import { afterEach, expect, it, vi } from 'vite-plus/test'

const ports = vi.hoisted(() => ({ invoke: vi.fn(), open: vi.fn(), close: vi.fn() }))
vi.mock('./nativeProtocol', () => ({ ensureNativeProtocol: vi.fn() }))
vi.mock('@tauri-apps/api/core', async () => ({
  invoke: (await import('./test/serviceFixtures')).framedInvoke((...args) => ports.invoke(...args))
}))
vi.mock('./languageOps', () => ({
  languageService: () => ({
    request: (envelope: { request: { type: string } }) =>
      envelope.request.type === 'closeStructureSession' ? ports.close() : ports.open()
  })
}))
import { installRuntimeKind, resetRuntimeKindForTests } from './runtimeKind'
import { openMcstructureSession } from './mcstructure'

afterEach(() => {
  resetRuntimeKindForTests()
  vi.resetAllMocks()
  vi.unstubAllGlobals()
})

it('does not close a structure session that never opened', async () => {
  ports.open.mockRejectedValue(new Error('open failed'))
  await expect(openMcstructureSession(new Uint8Array())).rejects.toThrow('open failed')
  expect(ports.close).not.toHaveBeenCalled()
})

it('awaits browser release when initial snapshot decoding fails', async () => {
  const { promise: gate, resolve: finishClose } = Promise.withResolvers<void>()
  ports.open.mockResolvedValue({ sessionId: 'fixture', scene: new Uint8Array() })
  ports.close.mockImplementation(async () => {
    await gate
  })
  const opening = openMcstructureSession(new Uint8Array())
  let settled = false
  void opening.then(
    () => {
      settled = true
    },
    () => {
      settled = true
    }
  )
  await vi.waitFor(() => expect(ports.close).toHaveBeenCalledOnce())
  expect(settled).toBe(false)
  const rejected = expect(opening).rejects.toThrow()
  finishClose()
  await rejected
})

it('preserves native decode and release failures when opening fails', async () => {
  ports.invoke.mockImplementation(
    async (
      command: string,
      args: { request?: { request?: { type?: string; sessionId?: string } } }
    ) => {
      if (command !== 'salp_dispatch') throw new Error(command)
      const type = args.request?.request?.type
      if (type === 'openStructureSession') {
        return {
          domain: 'world',
          // Not a scene snapshot, so decoding fails after the session opened.
          response: {
            type: 'structureSession',
            sessionId: 'fixture',
            scene: new Uint8Array([1, 2, 3])
          }
        }
      }
      if (type === 'closeStructureSession') throw new Error('close failed')
      throw new Error(type)
    }
  )
  installRuntimeKind('tauri')
  await expect(openMcstructureSession(new Uint8Array())).rejects.toMatchObject({
    errors: [expect.any(Error), expect.objectContaining({ message: 'close failed' })]
  })
  expect(ports.invoke).toHaveBeenCalledWith(
    'salp_dispatch',
    {
      request: {
        domain: 'world',
        request: { type: 'closeStructureSession', sessionId: 'fixture' }
      }
    },
    undefined
  )
})
