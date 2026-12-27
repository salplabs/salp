import { describe, expect, it, vi } from 'vite-plus/test'
import type { ScaffoldCatalog } from './contracts'

const catalog: ScaffoldCatalog = {
  projectTypes: [],
  reservedNamespaces: [],
  packTypes: [],
  targetVersions: [],
  currentStable: '',
  experimentalGameplay: [],
  individualFiles: []
}

vi.mock('./languageOps', () => ({
  languageCapabilities: vi.fn(),
  languageScaffoldCatalog: vi.fn(async () => catalog)
}))

import { loadScaffoldCatalog, loadWebCapabilities } from './webAdapter'
import { languageCapabilities } from './languageOps'

describe('web service capability boundary', () => {
  it('preserves valid capabilities and rejects malformed worker metadata', async () => {
    const capabilities = {
      version: '0.1.0',
      build: true,
      session: true,
      lsp: true,
      fileSystemAccessRequired: true,
      modes: ['debug', 'production']
    }
    vi.mocked(languageCapabilities).mockResolvedValueOnce(capabilities)
    await expect(loadWebCapabilities()).resolves.toBe(capabilities)
    vi.mocked(languageCapabilities).mockResolvedValueOnce({ ...capabilities, session: 'true' })
    await expect(loadWebCapabilities()).rejects.toMatchObject({ code: 'protocol-mismatch' })
  })
})

describe('web scaffold catalog', () => {
  it('loads scaffold catalog through the language worker client', async () => {
    await expect(loadScaffoldCatalog()).resolves.toBe(catalog)
  })
})

describe('world worker lifecycle', () => {
  it('terminates a worker whose project cannot be opened', async () => {
    const terminate = vi.fn()
    class FailedWorker {
      onmessage?: (event: unknown) => void
      terminate = terminate
      postMessage(request: { id: number; type?: string }) {
        if (request.type === 'salp/bedrock-data') return
        queueMicrotask(() =>
          this.onmessage?.({
            data: {
              id: request.id,
              ok: false,
              error: 'Permission denied'
            }
          })
        )
      }
    }
    vi.stubGlobal('Worker', FailedWorker)
    try {
      const { openWebWorldSession } = await import('./webAdapter')
      await expect(openWebWorldSession({} as FileSystemDirectoryHandle, 'world')).rejects.toThrow(
        'Permission denied'
      )
      expect(terminate).toHaveBeenCalledOnce()
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('rejects when Workers are unavailable instead of falling back in-process', async () => {
    vi.stubGlobal('Worker', undefined)
    try {
      const { openWebWorldSession } = await import('./webAdapter')
      await expect(openWebWorldSession({} as FileSystemDirectoryHandle, 'world')).rejects.toThrow(
        /Workers/
      )
    } finally {
      vi.unstubAllGlobals()
    }
  })
})

describe('web project session', () => {
  it('routes openWebProjectSession through the build worker, not main-thread WasmProjectSession', async () => {
    const openWorker = vi.fn(async () => ({
      build: vi.fn(),
      applyChanges: vi.fn(),
      flushCache: vi.fn(),
      setMode: vi.fn(async () => {}),
      configure: vi.fn(async () => {}),
      cancel: vi.fn(),
      dispose: vi.fn(async () => {})
    }))
    vi.doMock('./projectBuildWorker', () => ({ openWorkerProjectSession: openWorker }))
    vi.resetModules()
    try {
      const { openWebProjectSession } = await import('./webAdapter')
      const root = {} as FileSystemDirectoryHandle
      await openWebProjectSession(root, { mode: 'debug' })
      expect(openWorker).toHaveBeenCalledWith(root, { mode: 'debug' })
    } finally {
      vi.doUnmock('./projectBuildWorker')
      vi.resetModules()
    }
  })
})
