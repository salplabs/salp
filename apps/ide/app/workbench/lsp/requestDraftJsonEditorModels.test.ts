import { describe, expect, it, vi } from 'vitest'
import type { LanguageServerConnection } from '@salpland/ide-runtime/protocol'
import { requestDraftJsonEditorModels } from './requestDraftJsonEditorModels'
import { SCRATCH_DOCUMENT } from './scratchDocuments'

function connection() {
  return {
    ready: Promise.resolve(),
    query: vi
      .fn<LanguageServerConnection['query']>()
      .mockResolvedValue({ type: 'jsonEditorModels', models: [null] }),
    send: vi.fn(),
    toFileUri: (path: string) => `file:///project/${path}`
  }
}

function notifications(lsp: ReturnType<typeof connection>) {
  return lsp.send.mock.calls.map(([message]) => JSON.parse(message))
}

describe('requestDraftJsonEditorModels', () => {
  it.each([{}, { recursive: true, skipValidation: true }])(
    'queries unsaved JSON with its classification path and closes the document (%j)',
    async options => {
      const lsp = connection()
      const path = 'packs/behavior/loot_tables/entities/example.json'
      const source = '{ "pools": [] }\n'
      expect(await requestDraftJsonEditorModels(lsp, path, source, [''], options)).toEqual([null])
      const [opened, closed] = notifications(lsp)
      const uri = opened.params.textDocument.uri
      expect(uri).toMatch(new RegExp(`^file:///project/${SCRATCH_DOCUMENT}/[a-f0-9-]+/`))
      expect(uri.endsWith(`/${path}`)).toBe(true)
      expect(opened).toEqual({
        jsonrpc: '2.0',
        method: 'textDocument/didOpen',
        params: { textDocument: { uri, languageId: 'json', version: 1, text: source } }
      })
      expect(lsp.query).toHaveBeenCalledExactlyOnceWith({
        type: 'jsonEditorModels',
        uri,
        pointers: [''],
        recursive: false,
        known: [],
        ...options
      })
      expect(closed).toEqual({
        jsonrpc: '2.0',
        method: 'textDocument/didClose',
        params: { textDocument: { uri } }
      })
      expect(lsp.send).toHaveBeenCalledTimes(2)
    }
  )

  it('waits for workspace readiness before opening the document', async () => {
    const lsp = connection()
    let ready!: () => void
    lsp.ready = new Promise(resolve => {
      ready = resolve
    })
    const result = requestDraftJsonEditorModels(lsp, 'BP/loot_tables/test.json', '{}', [''])
    await Promise.resolve()
    expect(lsp.send).not.toHaveBeenCalled()
    ready()
    await result
    expect(lsp.send).toHaveBeenCalledTimes(2)
  })

  it('cancels while waiting for readiness without opening a document later', async () => {
    const lsp = connection()
    let ready!: () => void
    lsp.ready = new Promise(resolve => {
      ready = resolve
    })
    const owner = new AbortController()
    const result = requestDraftJsonEditorModels(lsp, 'BP/loot_tables/test.json', '{}', [''], {
      signal: owner.signal
    })
    const rejected = expect(result).rejects.toMatchObject({ name: 'AbortError' })
    owner.abort()
    await rejected
    ready()
    await Promise.resolve()
    expect(lsp.send).not.toHaveBeenCalled()
    expect(lsp.query).not.toHaveBeenCalled()
  })

  it('does not open a document when workspace readiness fails', async () => {
    const lsp = connection()
    lsp.ready = Promise.reject(new Error('Workspace closed'))
    await expect(
      requestDraftJsonEditorModels(lsp, 'BP/loot_tables/test.json', '{}', [''])
    ).rejects.toThrow('Workspace closed')
    expect(lsp.send).not.toHaveBeenCalled()
  })

  it('closes its scratch document when the backend query fails', async () => {
    const lsp = connection()
    lsp.query.mockRejectedValue(new Error('Catalog unavailable'))
    await expect(
      requestDraftJsonEditorModels(lsp, 'BP/loot_tables/test.json', '{}', [''])
    ).rejects.toThrow('Catalog unavailable')
    expect(notifications(lsp).map(message => message.method)).toEqual([
      'textDocument/didOpen',
      'textDocument/didClose'
    ])
  })

  it('closes promptly when the owner retires while the backend is still pending', async () => {
    const lsp = connection()
    lsp.query.mockImplementation(() => new Promise(() => {}))
    const owner = new AbortController()
    const result = requestDraftJsonEditorModels(lsp, 'BP/loot_tables/test.json', '{}', [''], {
      signal: owner.signal
    })
    const rejected = expect(result).rejects.toMatchObject({ name: 'AbortError' })
    await vi.waitFor(() => expect(lsp.query).toHaveBeenCalledOnce())
    owner.abort()
    await rejected
    expect(notifications(lsp).map(message => message.method)).toEqual([
      'textDocument/didOpen',
      'textDocument/didClose'
    ])
  })

  it('does not open a scratch document for an already retired owner', async () => {
    const lsp = connection()
    await expect(
      requestDraftJsonEditorModels(lsp, 'BP/loot_tables/test.json', '{}', [''], {
        signal: AbortSignal.abort()
      })
    ).rejects.toMatchObject({ name: 'AbortError' })
    expect(lsp.send).not.toHaveBeenCalled()
    expect(lsp.query).not.toHaveBeenCalled()
  })
})
