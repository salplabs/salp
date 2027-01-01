import { gzipSync } from 'node:zlib'
import { describe, expect, it, beforeEach, afterEach, vi } from 'vite-plus/test'
import { PROTOCOL_VERSION } from '@salplabs/protocol'
import {
  deleteDurableCache,
  matchDurableAsset,
  putDurableAsset,
  setDurableAssetCacheTestOverride,
  WASM_ASSET_CACHE
} from './durableAssetCache'

const WORKSPACE_WASM_URL = 'https://example.test/assets/salp_wasm_workspace_bg.wasm'

const artifacts = vi.hoisted(() => ({
  workspace: vi.fn(),
  world: vi.fn(),
  info: vi.fn(),
  data: vi.fn()
}))
vi.mock('@salplabs/salp-wasm/workspace', () => ({
  default: artifacts.workspace,
  protocolInfo: artifacts.info,
  initializeBedrockDataAsync: artifacts.data
}))
vi.mock('@salplabs/salp-wasm/world', () => ({
  default: artifacts.world,
  protocolInfo: artifacts.info,
  initializeBedrockDataAsync: artifacts.data
}))
vi.mock('@salplabs/salp-wasm/bedrock-data', () => ({ default: 'https://example.test/bedrock.bin' }))
vi.mock('@salplabs/salp-wasm/wasm-urls', () => ({
  workspaceWasmUrl: 'https://example.test/assets/salp_wasm_workspace_bg.wasm',
  worldWasmUrl: 'https://example.test/assets/salp_wasm_world_bg.wasm'
}))
import * as moduleShare from './wasmModuleShare'
import {
  assertWasmWorkerContext,
  loadWorkspaceWasm,
  loadWorldWasm,
  resetWasmArtifactLoaders
} from './wasmArtifacts'

import { installMemoryCaches } from './test/cacheStorage'

describe('wasmArtifacts', () => {
  afterEach(() => vi.unstubAllGlobals())
  beforeEach(async () => {
    await resetWasmArtifactLoaders()
    vi.clearAllMocks()
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(async () => new Response(new Uint8Array([1, 2, 3])))
    )
    artifacts.info.mockReturnValue({
      protocolVersion: PROTOCOL_VERSION,
      capabilities: ['build', 'language', 'world']
    })
  })

  it('initializes only the requested artifact and shares concurrent initialization', async () => {
    const first = loadWorkspaceWasm()
    expect(loadWorkspaceWasm()).toBe(first)
    await first
    expect(artifacts.workspace).toHaveBeenCalledTimes(1)
    expect(artifacts.world).not.toHaveBeenCalled()
    await Promise.all([loadWorkspaceWasm(), loadWorldWasm()])
    expect(artifacts.workspace).toHaveBeenCalledTimes(1)
    expect(artifacts.world).toHaveBeenCalledTimes(1)
    expect(fetch).toHaveBeenCalledTimes(1)
    expect(artifacts.data).toHaveBeenCalledTimes(2)
  })

  it('streams the compressed engine directly in a worker without a page or Cache Storage', async () => {
    const urls = await import('@salplabs/salp-wasm/wasm-urls')
    const url = WORKSPACE_WASM_URL + '.gz'
    vi.spyOn(urls, 'workspaceWasmUrl', 'get').mockReturnValue(url)
    try {
      const bytes = new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0])
      vi.stubGlobal(
        'fetch',
        vi.fn(async input => new Response(input === url ? new Uint8Array(gzipSync(bytes)) : bytes))
      )
      artifacts.workspace.mockImplementationOnce(async response => {
        await WebAssembly.compileStreaming(response)
      })
      await loadWorkspaceWasm()
      expect(fetch).toHaveBeenCalledWith(url)
    } finally {
      vi.restoreAllMocks()
    }
  })

  it('uses the shared engine without making a second workspace request', async () => {
    const compile = () => new WebAssembly.Module(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]))
    const module = compile()
    const offer = vi.spyOn(moduleShare, 'requestWorkspaceModule').mockResolvedValue(module)
    try {
      await Promise.all([loadWorkspaceWasm(), loadWorldWasm()])
      expect(artifacts.workspace).toHaveBeenCalledExactlyOnceWith({ module_or_path: module })
      expect(artifacts.world).toHaveBeenCalledExactlyOnceWith()
      expect(offer).toHaveBeenCalledOnce()
      expect(fetch).toHaveBeenCalledExactlyOnceWith('https://example.test/bedrock.bin')
    } finally {
      offer.mockRestore()
    }
  })

  it.each([
    ['workspace', loadWorkspaceWasm],
    ['world', loadWorldWasm]
  ] as const)(
    'allows %s initialization to recover after a transient failure',
    async (kind, load) => {
      artifacts[kind]
        .mockRejectedValueOnce(new TypeError('WASM fetch failed'))
        .mockResolvedValueOnce(undefined)
      const failed = load()
      expect(load()).toBe(failed)
      await expect(failed).rejects.toMatchObject({ code: 'internal' })
      const retried = load()
      expect(load()).toBe(retried)
      await expect(retried).resolves.toHaveProperty('protocolInfo')
      expect(artifacts[kind]).toHaveBeenCalledTimes(2)
      expect(load()).toBe(retried)
    }
  )

  it('gives the build artifact the Dash compiler', async () => {
    await loadWorkspaceWasm()
    const { dash } = (globalThis as unknown as { __salpPrograms: Record<string, Function> })
      .__salpPrograms
    const host = { load: async () => [], call: () => '', emit: () => 0 }
    await expect(dash('not a request', host)).rejects.toThrow(/JSON/)
  })

  it('retries a failed data fetch before publishing an initialized artifact', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(new Response(null, { status: 404 }))
    await expect(loadWorkspaceWasm()).rejects.toThrow(/Bedrock resource fetch failed/)
    expect(artifacts.data).not.toHaveBeenCalled()
    await loadWorkspaceWasm()
    expect(artifacts.data).toHaveBeenCalledTimes(1)
    expect(fetch).toHaveBeenCalledTimes(2)
  })

  it('refetches data rejected by the bundle reader', async () => {
    artifacts.data.mockRejectedValueOnce(new Error('invalid Bedrock checksum'))
    await expect(loadWorkspaceWasm()).rejects.toThrow(/invalid Bedrock checksum/)
    await loadWorkspaceWasm()
    expect(artifacts.data).toHaveBeenCalledTimes(2)
    expect(fetch).toHaveBeenCalledTimes(2)
  })

  it.each(['build', 'language'])(
    'rejects a workspace engine that only advertises %s',
    async only => {
      artifacts.info.mockReturnValue({ protocolVersion: PROTOCOL_VERSION, capabilities: [only] })
      await expect(loadWorkspaceWasm()).rejects.toMatchObject({
        name: 'HostFailure',
        code: 'protocol-mismatch',
        message: expect.stringMatching(/incompatible protocol/)
      })
    }
  )

  it('rejects a stale generated protocol version', async () => {
    artifacts.info.mockReturnValue({
      protocolVersion: PROTOCOL_VERSION + 1,
      capabilities: ['world']
    })
    await expect(loadWorldWasm()).rejects.toMatchObject({
      name: 'HostFailure',
      code: 'protocol-mismatch',
      message: expect.stringMatching(/incompatible protocol/)
    })
  })

  it('bans combined main-thread WASM outside workers/tests', () => {
    const env = process.env.VITEST
    const nodeEnv = process.env.NODE_ENV
    delete process.env.VITEST
    process.env.NODE_ENV = 'production'
    try {
      expect(() => assertWasmWorkerContext('test')).toThrow(/main thread/)
    } finally {
      if (env === undefined) delete process.env.VITEST
      else process.env.VITEST = env
      process.env.NODE_ENV = nodeEnv
    }
  })

  it('deletes a poisoned durable WASM entry and retries once from network', async () => {
    installMemoryCaches('withDelete')
    setDurableAssetCacheTestOverride(true)
    try {
      const poisoned = new Uint8Array([0xde, 0xad, 0xbe, 0xef])
      await putDurableAsset(WASM_ASSET_CACHE, WORKSPACE_WASM_URL, poisoned, 'application/wasm')
      expect((await matchDurableAsset(WASM_ASSET_CACHE, WORKSPACE_WASM_URL))?.byteLength).toBe(4)

      const good = new Uint8Array(64)
      good[0] = 0x00
      good[1] = 0x61 // a
      good[2] = 0x73 // s
      good[3] = 0x6d // m
      const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input)
        if (url === WORKSPACE_WASM_URL) {
          return new Response(good, {
            status: 200,
            headers: { 'Content-Type': 'application/wasm' }
          })
        }
        return new Response(new Uint8Array([1, 2, 3]), { status: 200 })
      })
      vi.stubGlobal('fetch', fetchMock)

      artifacts.workspace
        .mockImplementationOnce(async (response: Response) => {
          expect(new Uint8Array(await response.arrayBuffer())).toEqual(poisoned)
          throw new WebAssembly.CompileError('poisoned wasm')
        })
        .mockImplementationOnce(async (response: Response) => {
          expect(new Uint8Array(await response.arrayBuffer())).toEqual(good)
        })

      await loadWorkspaceWasm()
      expect(artifacts.workspace).toHaveBeenCalledTimes(2)
      expect(fetchMock).toHaveBeenCalledWith(WORKSPACE_WASM_URL, { cache: 'no-store' })
      // Persistence may finish after streaming compilation.
      await vi.waitFor(async () => {
        expect((await matchDurableAsset(WASM_ASSET_CACHE, WORKSPACE_WASM_URL))?.byteLength).toBe(64)
      })
    } finally {
      setDurableAssetCacheTestOverride(undefined)
      await deleteDurableCache(WASM_ASSET_CACHE)
    }
  })

  it('streams just the stored byte range on a cache hit', async () => {
    installMemoryCaches('withDelete')
    const bytes = new Uint8Array([99, 0, 97, 115, 109, 1, 0, 0, 0, 88]).subarray(1, 9)
    await putDurableAsset(WASM_ASSET_CACHE, WORKSPACE_WASM_URL, bytes, 'application/wasm')
    setDurableAssetCacheTestOverride(true)
    try {
      artifacts.workspace.mockImplementationOnce(async (input: Response) => {
        await WebAssembly.compileStreaming(input)
      })
      await loadWorkspaceWasm()
      expect(artifacts.workspace).toHaveBeenCalledTimes(1)
    } finally {
      setDurableAssetCacheTestOverride(undefined)
    }
  })
})
