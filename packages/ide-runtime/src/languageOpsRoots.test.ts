import { afterEach, expect, it, vi } from 'vite-plus/test'
import { encodeFrame } from '@salplabs/protocol'
import { frameCall } from './test/serviceFixtures'

afterEach(() => {
  vi.unstubAllGlobals()
  vi.doUnmock('./wasmArtifacts')
})

it.each([false, true])(
  'releases rooted worker operations on completion (failure=%s)',
  async fail => {
    vi.resetModules()
    const registerProjectRoot = vi.fn()
    const unregisterProjectRoot = vi.fn()
    const mod = {
      registerProjectRoot,
      unregisterProjectRoot,
      dispatch: vi.fn(async () => {
        if (fail) throw new Error('read failed')
        return encodeFrame({ domain: 'fs', response: { type: 'paths', paths: ['BP/a.json'] } })
      })
    }
    vi.doMock('./wasmArtifacts', () => ({ loadWorkspaceWasm: async () => mod }))
    const scope = { postMessage: vi.fn(), onmessage: (_: MessageEvent) => {} }
    vi.stubGlobal('self', scope)
    await import('./languageOps.worker')
    const call = frameCall({
      domain: 'fs',
      request: { type: 'discoverFiles', rootPath: 'browser-root-1' }
    })
    scope.onmessage({
      data: { id: 1, ...call, root: {}, rootPath: 'browser-root-1' }
    } as MessageEvent)
    await vi.waitFor(() => expect(scope.postMessage).toHaveBeenCalledOnce())
    expect(registerProjectRoot).toHaveBeenCalledOnce()
    expect(unregisterProjectRoot).toHaveBeenCalledExactlyOnceWith(
      registerProjectRoot.mock.calls[0]![0]
    )
    expect(scope.postMessage.mock.calls[0]![0].ok).toBe(!fail)
  }
)
