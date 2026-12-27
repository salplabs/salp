// @vitest-environment jsdom

import { mountOwner } from '../../../test/owner'
import { useIdeWorkspace } from '../editor/useIdeWorkspace'
import { useSalpEditorWorkspace } from '../editor/useSalpEditorWorkspace'
import { EditorState } from '@codemirror/state'
import { LSPPlugin, serverDiagnosticsAt, type LSPClient } from '@salpland/codemirror-lsp'
import { EditorView, type ViewUpdate } from '@codemirror/view'
import { describe, expect, it, vi } from 'vite-plus/test'
import {
  createIdeLspClient,
  IdeLspWorkspace,
  sanitizeLspHtml,
  shouldAttachSalpLsp
} from './ideLspWorkspace'
import { applyWorkspaceEdit } from './lspDocumentFeatures'
import { lspLanguageIdFromPath } from '../codemirror/editorLanguage'
import { closeHeadlessLspDocument, syncHeadlessLspDocument } from './headlessLspDocument'

function initializeTransport() {
  const receiver: { current?: (message: string) => void } = {}
  const sent: Array<{ method?: string; params?: any }> = []
  const transport = {
    subscribe(handler: (message: string) => void) {
      receiver.current = handler
    },
    unsubscribe() {
      delete receiver.current
    },
    send(message: string) {
      const payload = JSON.parse(message)
      sent.push(payload)
      if (payload.method === 'initialize') {
        queueMicrotask(() =>
          receiver.current?.(
            JSON.stringify({
              jsonrpc: '2.0',
              id: payload.id,
              result: { capabilities: { textDocumentSync: 2 } }
            })
          )
        )
      }
    }
  }
  return { transport, receiver, sent }
}

function mockLspClient() {
  return {
    didOpen: vi.fn(),
    didClose: vi.fn(),
    sync: vi.fn()
  } as unknown as LSPClient
}

describe('ide LSP helpers', () => {
  it('sanitizes script and event handlers from server HTML', () => {
    const dirty = `<p onclick="alert(1)">hi</p><script>evil()</script><a href="javascript:alert(1)">x</a>`
    const clean = sanitizeLspHtml(dirty)
    expect(clean).not.toContain('<script')
    expect(clean).not.toContain('onclick=')
    expect(clean).not.toContain('javascript:')
  })

  it('strips unquoted event handlers and style attributes', () => {
    const dirty = `<img src=x onerror=alert(1)><div style="background:url(javascript:1)">ok</div>`
    const clean = sanitizeLspHtml(dirty)
    expect(clean).not.toContain('onerror')
    expect(clean).not.toContain('style=')
    expect(clean).not.toContain('javascript:')
  })

  it('truncates extremely long documentation HTML', () => {
    const huge = `<p>${'x'.repeat(12_000)}</p>`
    const clean = sanitizeLspHtml(huge)
    expect(clean.length).toBeLessThan(huge.length)
    expect(clean.endsWith('…')).toBe(true)
  })

  it('only attaches Salp LSP for supported languages', () => {
    expect(shouldAttachSalpLsp('BP/entities/cow.json')).toBe(true)
    expect(shouldAttachSalpLsp('BP/a.jsonc')).toBe(true)
    expect(shouldAttachSalpLsp('BP/anim.molang')).toBe(true)
    expect(shouldAttachSalpLsp('BP/scripts/main.ts')).toBe(true)
    expect(lspLanguageIdFromPath('BP/a.jsonc')).toBe('jsonc')
  })
})

describe('IdeLspWorkspace navigation', () => {
  function definitionClient(definition: { current: unknown }) {
    let receive: ((message: string) => void) | undefined
    const serverDefinitions = vi.fn()
    const layered = vi.fn(async (_path: string, _position: unknown) => [
      {
        path: `${VANILLA}resource_pack/models/entity/bee.geo.json`,
        range: { start: { line: 2, character: 1 }, end: { line: 2, character: 4 } }
      }
    ])
    const created = createIdeLspClient({
      rootUri: 'file:///pack',
      toFileUri: path => `file:///pack/${path}`,
      toProjectPath: uri => uri.slice('file:///pack/'.length),
      layeredDefinitions: layered,
      transport: {
        subscribe: callback => {
          receive = callback
        },
        unsubscribe: () => {},
        send(message) {
          const request = JSON.parse(message)
          if (request.method === 'textDocument/definition') serverDefinitions()
          if (request.id !== undefined)
            queueMicrotask(() =>
              receive?.(
                JSON.stringify({
                  jsonrpc: '2.0',
                  id: request.id,
                  result:
                    request.method === 'initialize'
                      ? { capabilities: { textDocumentSync: 2 } }
                      : definition.current
                })
              )
            )
        }
      }
    })
    return { ...created, layered, serverDefinitions }
  }
  const VANILLA = `__vanilla__/stable/1.21.0/${'a'.repeat(40)}/`
  const vanillaGeometry = {
    uri: `file:///pack/${VANILLA}resource_pack/models/entity/bee.geo.json`,
    range: { start: { line: 2, character: 1 }, end: { line: 2, character: 4 } }
  }

  it('asks the layered session answer only when the project has no definition', async () => {
    const definition = { current: [] as unknown }
    const { client, workspace, layered } = definitionClient(definition)
    const uri = 'file:///pack/RP/entity/custom.json'
    const params = { textDocument: { uri }, position: { line: 0, character: 3 } }
    try {
      workspace.openExternalFile(uri, 'json', '{}')
      expect(await client.request('textDocument/definition', params)).toEqual([vanillaGeometry])
      expect(layered).toHaveBeenCalledWith('RP/entity/custom.json', params.position)
      definition.current = [{ uri: 'file:///pack/RP/models/custom.geo.json', range: {} }]
      expect(await client.request('textDocument/definition', params)).toEqual(definition.current)
      expect(layered).toHaveBeenCalledTimes(1)
      // An empty layered answer keeps the session's own.
      definition.current = []
      layered.mockResolvedValueOnce([])
      expect(await client.request('textDocument/definition', params)).toEqual([])
    } finally {
      client.disconnect()
    }
  })

  it('resolves a vanilla file layered before asking the session', async () => {
    const definition = { current: [] as unknown }
    const { client, workspace, layered, serverDefinitions } = definitionClient(definition)
    const path = `${VANILLA}resource_pack/entity/bee.entity.json`
    const uri = `file:///pack/${path}`
    const params = { textDocument: { uri }, position: { line: 0, character: 3 } }
    try {
      workspace.openExternalFile(uri, 'json', '{}')
      expect(await client.request('textDocument/definition', params)).toEqual([vanillaGeometry])
      expect(layered).toHaveBeenCalledWith(path, params.position)
      expect(serverDefinitions).not.toHaveBeenCalled()
    } finally {
      client.disconnect()
    }
  })
  function connect(options: Partial<Parameters<typeof createIdeLspClient>[0]>) {
    const { transport } = initializeTransport()
    return createIdeLspClient({
      rootUri: 'file:///pack',
      transport,
      toProjectPath: uri => uri.replace('file:///pack/', ''),
      toFileUri: path => path,
      ...options
    })
  }

  it('sends file jumps through the shell openers instead of the text preview', async () => {
    const openLocation = vi.fn().mockResolvedValue(undefined)
    const displayFile = vi.fn()
    const { workspace } = connect({ openLocation, displayFile })
    await expect(
      workspace.displayFile('file:///pack/RP/textures/a.png', { line: 3, character: 1 })
    ).resolves.toBeNull()
    expect(openLocation).toHaveBeenCalledWith('RP/textures/a.png', { line: 3, character: 1 })
    expect(displayFile).not.toHaveBeenCalled()
  })

  it('opens documentation file links with their position', async () => {
    const openLocation = vi.fn().mockResolvedValue(undefined)
    const { client } = connect({ openLocation })
    const open = (
      client as unknown as {
        config: { openFileLink: (uri: string, position?: unknown) => unknown }
      }
    ).config.openFileLink
    await open('file:///pack/BP/entities/cow.json', { line: 4, character: 2 })
    expect(openLocation).toHaveBeenCalledWith('BP/entities/cow.json', { line: 4, character: 2 })
  })
})

describe('IdeLspWorkspace document ownership', () => {
  it('fans retained diagnostics out to every view of one URI', async () => {
    const { transport, receiver } = initializeTransport()
    const { client } = createIdeLspClient({
      rootUri: 'file:///pack',
      transport,
      toProjectPath: uri => uri,
      toFileUri: path => path
    })
    await client.initializing
    const extension = client.plugin('file:///pack/one.json', 'json')
    const first = new EditorView({
      state: EditorState.create({ doc: 'bad', extensions: extension })
    })
    const second = new EditorView({
      state: EditorState.create({ doc: 'bad', extensions: extension })
    })
    try {
      receiver.current?.(
        JSON.stringify({
          jsonrpc: '2.0',
          method: 'textDocument/publishDiagnostics',
          params: {
            uri: 'file:///pack/one.json',
            version: 0,
            diagnostics: [
              {
                range: { start: { line: 0, character: 0 }, end: { line: 0, character: 3 } },
                severity: 2,
                source: 'salp',
                code: 'demo',
                message: 'Invalid value'
              }
            ]
          }
        })
      )
      expect(serverDiagnosticsAt(first, 0, 3)).toHaveLength(1)
      expect(serverDiagnosticsAt(second, 0, 3)).toHaveLength(1)
    } finally {
      first.destroy()
      second.destroy()
      client.disconnect()
    }
  })

  it('opts into workspace diagnostics and progress and forwards both', async () => {
    const { transport, receiver, sent } = initializeTransport()
    const onDiagnostics = vi.fn()
    const onProgress = vi.fn()
    const { client } = createIdeLspClient({
      rootUri: 'file:///pack',
      transport,
      toProjectPath: uri => uri,
      toFileUri: path => 'file:///pack/' + path,
      workspaceDiagnostics: true,
      onDiagnostics,
      onProgress
    })
    await client.initializing
    const initialize = sent.find(message => message.method === 'initialize')!
    expect(initialize.params.initializationOptions).toEqual({ workspaceDiagnostics: true })
    expect(initialize.params.capabilities.window.workDoneProgress).toBe(true)
    expect(initialize.params.capabilities.window.showMessage).toEqual({})
    expect(initialize.params.capabilities.workspace.symbol).toBeDefined()
    expect(initialize.params.capabilities.workspace.workspaceEdit.documentChanges).toBe(true)

    const diagnostics = [
      { range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } }, message: 'x' }
    ]
    receiver.current?.(
      JSON.stringify({
        jsonrpc: '2.0',
        method: 'textDocument/publishDiagnostics',
        params: { uri: 'file:///pack/closed.json', diagnostics }
      })
    )
    expect(onDiagnostics).toHaveBeenCalledWith('file:///pack/closed.json', diagnostics)
    receiver.current?.(
      JSON.stringify({
        jsonrpc: '2.0',
        method: 'textDocument/publishDiagnostics',
        params: {
          uri: 'file:///pack/__salp_agent_schema__/lookup/BP/loot_tables/context.json',
          diagnostics
        }
      })
    )
    expect(onDiagnostics).toHaveBeenCalledTimes(1)
    const ordinary = 'file:///pack/BP/entities/my__salp_agent_schema__draft.json'
    receiver.current?.(
      JSON.stringify({
        jsonrpc: '2.0',
        method: 'textDocument/publishDiagnostics',
        params: { uri: ordinary, diagnostics }
      })
    )
    expect(onDiagnostics).toHaveBeenCalledWith(ordinary, diagnostics)
    receiver.current?.(
      JSON.stringify({
        jsonrpc: '2.0',
        method: '$/progress',
        params: { token: 'salp/indexing', value: { kind: 'report', percentage: 40 } }
      })
    )
    expect(onProgress).toHaveBeenCalledWith('salp/indexing', { kind: 'report', percentage: 40 })
    client.disconnect()
  })

  it('uses one canonical document and mirrors edits to every view', () => {
    const client = mockLspClient()
    const workspace = new IdeLspWorkspace(client, {
      toProjectPath: uri => uri,
      toFileUri: path => path
    })
    const first = new EditorView({ state: EditorState.create({ doc: 'one' }) })
    const second = new EditorView({ state: EditorState.create({ doc: 'one' }) })
    const plugins = new Map<EditorView, { uri: string; clear: ReturnType<typeof vi.fn> }>([
      [first, { uri: 'file:///one.json', clear: vi.fn() }],
      [second, { uri: 'file:///one.json', clear: vi.fn() }]
    ])
    const getPlugin = vi
      .spyOn(LSPPlugin, 'get')
      .mockImplementation(view => plugins.get(view) as unknown as LSPPlugin)

    try {
      workspace.openFile('file:///one.json', 'json', first)
      workspace.openFile('file:///one.json', 'json', second)
      const startState = first.state
      const transaction = startState.update({ changes: { from: 3, insert: '!' } })
      first.setState(transaction.state)
      workspace.acceptViewUpdate(first, {
        view: first,
        startState,
        state: transaction.state,
        changes: transaction.changes,
        transactions: [transaction]
      } as unknown as ViewUpdate)

      expect(first.state.doc.toString()).toBe('one!')
      expect(second.state.doc.toString()).toBe('one!')
      expect(workspace.getFile('file:///one.json')?.doc.toString()).toBe('one')
      expect(plugins.get(second)!.clear).not.toHaveBeenCalled()
      const updates = workspace.syncFiles()
      expect(updates).toHaveLength(1)
      expect(updates[0]!.changes.apply(updates[0]!.prevDoc).toString()).toBe('one!')
      expect(plugins.get(first)!.clear).toHaveBeenCalledOnce()
      expect(plugins.get(second)!.clear).toHaveBeenCalledOnce()
      expect(client.didOpen).toHaveBeenCalledOnce()
      expect(client.didClose).not.toHaveBeenCalled()
    } finally {
      getPlugin.mockRestore()
      first.destroy()
      second.destroy()
    }
  })

  it('restores a stale reopened view from the retained canonical document', async () => {
    const client = mockLspClient()
    const workspace = new IdeLspWorkspace(client, {
      toProjectPath: uri => uri,
      toFileUri: path => path
    })
    const current = new EditorView({ state: EditorState.create({ doc: 'current' }) })
    const stale = new EditorView({ state: EditorState.create({ doc: 'stale' }) })

    workspace.openFile('file:///one.json', 'json', current)
    workspace.closeFile('file:///one.json', current)
    workspace.openFile('file:///one.json', 'json', stale)

    await Promise.resolve()
    expect(stale.state.doc.toString()).toBe('current')
    expect(client.didOpen).toHaveBeenCalledOnce()
    expect(client.didClose).not.toHaveBeenCalled()
    current.destroy()
    stale.destroy()
  })

  it('keeps a headless tree document open until the tree releases it', () => {
    const client = mockLspClient()
    const workspace = new IdeLspWorkspace(client, {
      toProjectPath: uri => uri.replace('file://', ''),
      toFileUri: path => `file://${path}`
    })

    workspace.openExternalFile('file:///tree.json', 'json', '{"one":1}')
    workspace.openExternalFile('file:///tree.json', 'json', '{"one":2}')
    workspace.syncFiles()
    expect(workspace.getFile('file:///tree.json')?.doc.toString()).toBe('{"one":2}')
    expect(client.didOpen).toHaveBeenCalledOnce()
    expect(client.sync).toHaveBeenCalled()

    workspace.closeExternalFile('file:///tree.json')
    expect(client.didClose).toHaveBeenCalledOnce()
    expect(workspace.getFile('file:///tree.json')).toBeNull()
  })

  it('closes files without an editor when they or their folder are deleted', async () => {
    const client = mockLspClient()
    const workspace = new IdeLspWorkspace(client, {
      toProjectPath: uri => uri.replace('file:///', ''),
      toFileUri: path => `file:///${path}`,
      loadFile: async path => ({ path, content: '{}' })
    })
    const paths = ['BP/entities/a.json', 'BP/entities/b.json', 'BP/entities2/c.json']
    for (const path of paths) await workspace.requestFile(`file:///${path}`)
    const view = new EditorView({ state: EditorState.create({ doc: '{}' }) })
    workspace.openFile('file:///BP/entities/b.json', 'json', view)

    workspace.dropRequestedFiles('BP/entities')
    // An editor owns `b.json`, so it closes with its tab.
    expect(vi.mocked(client.didClose).mock.calls).toEqual([['file:///BP/entities/a.json']])
    workspace.dropRequestedFiles('BP/entities2/c.json')
    expect(client.didClose).toHaveBeenLastCalledWith('file:///BP/entities2/c.json')
    view.destroy()
  })
})

describe('IdeLspWorkspace synchronization and mapping', () => {
  async function connectedWorkspace() {
    let receive: ((message: string) => void) | undefined
    const sent: Array<{ method: string; params: any }> = []
    const applyFileUpdate = vi.fn()
    const { client, workspace } = createIdeLspClient({
      rootUri: 'file:///pack',
      toProjectPath: uri => uri,
      toFileUri: path => path,
      applyFileUpdate,
      transport: {
        subscribe(handler) {
          receive = handler
        },
        unsubscribe() {
          receive = undefined
        },
        send(message) {
          const payload = JSON.parse(message)
          sent.push(payload)
          if (payload.id != null)
            queueMicrotask(() =>
              receive?.(
                JSON.stringify({
                  jsonrpc: '2.0',
                  id: payload.id,
                  result:
                    payload.method === 'initialize'
                      ? { capabilities: { textDocumentSync: 2 } }
                      : null
                })
              )
            )
        }
      }
    })
    await client.initializing
    return { client, workspace, sent, applyFileUpdate }
  }

  it.each(['\r\n', '\r'])('ignores unchanged normalized headless source (%j)', async separator => {
    const { client, workspace, sent } = await connectedWorkspace()
    const uri = 'file:///pack/headless.json'
    const source = ['{', '"counter":0', '}'].join(separator)
    let owner = syncHeadlessLspDocument(
      { workspace: null, uri: null },
      workspace,
      uri,
      'headless.json',
      source
    )
    try {
      owner = syncHeadlessLspDocument(owner, workspace, uri, 'headless.json', source)
      workspace.openExternalFile(uri, 'json', source)
      workspace.openExternalFile(uri, 'json', source)
      workspace.updateDetachedFile(uri, source)
      await Promise.resolve()
      expect(workspace.getFile(uri)?.doc.toString()).toBe('{\n"counter":0\n}')
      expect(workspace.getFile(uri)?.version).toBe(0)
      expect(sent.filter(message => message.method === 'textDocument/didOpen')).toHaveLength(1)
      expect(sent.filter(message => message.method === 'textDocument/didChange')).toHaveLength(0)
      owner = syncHeadlessLspDocument(
        owner,
        workspace,
        uri,
        'headless.json',
        source.replace('0', '1')
      )
      await Promise.resolve()
      expect(workspace.getFile(uri)?.doc.toString()).toBe('{\n"counter":1\n}')
      expect(workspace.getFile(uri)?.version).toBe(1)
      expect(sent.filter(message => message.method === 'textDocument/didChange')).toHaveLength(1)
    } finally {
      closeHeadlessLspDocument(owner)
      client.disconnect()
    }
  })

  it('keeps an attached text view authoritative when a headless owner synchronizes', async () => {
    const { client, workspace, sent } = await connectedWorkspace()
    const uri = 'file:///pack/shared.json'
    const view = new EditorView({
      state: EditorState.create({ doc: 'text source', extensions: client.plugin(uri, 'json') })
    })
    const owner = syncHeadlessLspDocument(
      { workspace: null, uri: null },
      workspace,
      uri,
      'shared.json',
      'stale visual source'
    )
    try {
      await Promise.resolve()
      expect(view.state.doc.toString()).toBe('text source')
      expect(workspace.getFile(uri)?.doc.toString()).toBe('text source')
      expect(sent.filter(message => message.method === 'textDocument/didOpen')).toHaveLength(1)
      expect(sent.filter(message => message.method === 'textDocument/didChange')).toHaveLength(0)
      closeHeadlessLspDocument(owner)
      expect(workspace.getFile(uri)).not.toBeNull()
    } finally {
      view.destroy()
      workspace.dropFile(uri)
      client.disconnect()
    }
  })

  it('preserves the server document and incremental mappings in every view until sync', async () => {
    const { client, workspace, sent } = await connectedWorkspace()
    const uri = 'file:///pack/a.json'
    const extension = client.plugin(uri, 'json')
    const source = `value${' '.repeat(1100)}`
    const first = new EditorView({
      state: EditorState.create({ doc: source, extensions: extension })
    })
    const second = new EditorView({
      state: EditorState.create({
        doc: source,
        selection: { anchor: 3 },
        extensions: extension
      })
    })
    let third: EditorView | undefined
    try {
      first.dispatch({ changes: { from: 0, insert: 'x' } })
      second.dispatch({ changes: { from: 0, insert: 'y' } })
      expect(first.state.doc.toString()).toBe(`yx${source}`)
      expect(second.state.selection.main.head).toBe(5)
      expect(workspace.getFile(uri)?.doc.toString()).toBe(source)
      expect(workspace.getFile(uri)?.version).toBe(0)
      third = new EditorView({ state: EditorState.create({ doc: 'stale', extensions: extension }) })
      await Promise.resolve()
      expect(third.state.doc.toString()).toBe(`yx${source}`)
      for (const view of [first, second, third]) {
        const plugin = LSPPlugin.get(view)!
        expect(plugin.syncedDoc.toString()).toBe(source)
        expect(plugin.unsyncedChanges.apply(plugin.syncedDoc).eq(view.state.doc)).toBe(true)
        expect(plugin.unsyncedChanges.mapPos(3)).toBe(5)
      }
      client.sync()
      await Promise.resolve()
      expect(workspace.getFile(uri)?.doc.toString()).toBe(`yx${source}`)
      expect(workspace.getFile(uri)?.version).toBe(1)
      const updates = sent.filter(message => message.method === 'textDocument/didChange')
      expect(updates).toHaveLength(1)
      expect(updates[0]!.params.contentChanges).toEqual([
        {
          range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } },
          text: 'yx'
        }
      ])
    } finally {
      first.destroy()
      second.destroy()
      third?.destroy()
      client.disconnect()
    }
  })

  it.each([
    { typing: true, diff: false },
    { typing: false, diff: false },
    { typing: false, diff: true }
  ])(
    'saves a retained tab reactivated during Save All (new typing: $typing, split diff: $diff)',
    async ({ typing, diff }) => {
      const saveText = vi.fn(async () => true)
      const { client, workspace } = await connectedWorkspace()
      const uri = 'file:///pack/a.json'
      const source = '{"a":1}'
      const documents = useIdeWorkspace()
      const owner = mountOwner(() =>
        useSalpEditorWorkspace(
          {
            documents,
            readonly: false,
            lspClient: client,
            lspConnection: null,
            lspWorkspace: workspace,
            toFileUri: path => `file:///pack/${path}`,
            fontSize: 13,
            tabSize: 4,
            formatOnSaveJson: true,
            formatOnSaveJsonc: false,
            formatOnSaveMcfunction: false,
            resolveFileIcon: null,
            editorContexts: {},
            saveText,
            saveBytes: vi.fn()
          },
          vi.fn()
        )
      )
      let view: EditorView | undefined
      try {
        if (diff) {
          documents.openDiff({ path: 'a.json', patch: '', staged: false })
          documents.createGroupBeside(documents.groupStore.getFocusedGroupId(), 'after')
        }
        const { tab } = documents.open({ path: 'a.json', content: '{}', preview: false })
        const resource = documents.getResource(tab.path)!
        await resource.flush()
        await resource.commitSource(source)
        workspace.openExternalFile(uri, 'json', source)
        documents.open({ path: 'other.txt', content: '', preview: false })
        const reply = Promise.withResolvers<unknown>()
        const request = vi.spyOn(client, 'request').mockReturnValueOnce(reply.promise)
        const saving = owner.value.__exposed.saveAll()
        await vi.waitFor(() =>
          expect(request).toHaveBeenCalledWith(
            'textDocument/formatting',
            expect.objectContaining({ textDocument: { uri } })
          )
        )

        documents.setActiveTab(documents.groupStore.getFocusedGroupId(), tab.id)
        view = new EditorView({ doc: source, extensions: client.plugin(uri, 'json') })
        await Promise.resolve()
        owner.value.setGroupRef(diff ? 1 : 0, {
          flush: () => resource.commitSource(view!.state.doc.toString())
        })
        if (typing) view.dispatch({ changes: { from: 5, to: 6, insert: '2' } })
        reply.resolve([
          {
            range: { start: { line: 0, character: 0 }, end: { line: 0, character: source.length } },
            newText: '{"a": 1}'
          }
        ])
        await saving
        if (typing) expect(JSON.parse(view.state.doc.toString())).toEqual({ a: 2 })
        else {
          expect(saveText).toHaveBeenCalledWith('a.json', '{"a": 1}')
          expect(resource.snapshot().dirty).toBe(false)
        }
      } finally {
        view?.destroy()
        owner.unmount()
        await documents.disposeActivation()
        client.disconnect()
      }
    }
  )

  it('synchronizes edits to retained multiline files through didChange', async () => {
    const { client, workspace, sent, applyFileUpdate } = await connectedWorkspace()
    const uri = 'file:///pack/a.json'
    try {
      const source = `first\nsecond\n${' '.repeat(1100)}`
      workspace.openExternalFile(uri, 'json', source)
      expect(workspace.getFile(uri)?.doc.lines).toBe(3)
      workspace.updateFile(uri, { changes: { from: 6, to: 12, insert: 'updated' } })
      await Promise.resolve()
      expect(applyFileUpdate).toHaveBeenCalledWith(uri, source.replace('second', 'updated'), source)
      expect(workspace.getFile(uri)?.doc.toString()).toBe(source.replace('second', 'updated'))
      const update = sent.find(message => message.method === 'textDocument/didChange')!
      expect(update.params.textDocument.version).toBe(1)
      expect(update.params.contentChanges).toEqual([
        {
          range: { start: { line: 1, character: 0 }, end: { line: 1, character: 6 } },
          text: 'updated'
        }
      ])
    } finally {
      client.disconnect()
    }
  })

  it('finishes a workspace edit only once files without an editor hold it', async () => {
    const { client, workspace, applyFileUpdate } = await connectedWorkspace()
    const uri = 'file:///pack/a.json'
    try {
      workspace.openExternalFile(uri, 'json', 'old')
      let written!: () => void
      applyFileUpdate.mockReturnValueOnce(new Promise<void>(resolve => (written = resolve)))
      let done = false
      const edit = applyWorkspaceEdit(client, {
        changes: {
          [uri]: [
            {
              range: { start: { line: 0, character: 0 }, end: { line: 0, character: 3 } },
              newText: 'new'
            }
          ]
        }
      }).then(applied => (done = applied))
      await vi.waitFor(() => expect(applyFileUpdate).toHaveBeenCalled())
      await new Promise(resolve => setTimeout(resolve))
      expect(done).toBe(false)
      written()
      await edit
      expect(done).toBe(true)
    } finally {
      client.disconnect()
    }
  })

  it('sends a visual editor commit as the span it changed, not the whole document', async () => {
    const { client, workspace, sent } = await connectedWorkspace()
    const uri = 'file:///pack/a.json'
    try {
      // Past two 4096-character blocks, so both block scans run.
      const padding = ' '.repeat(9000)
      const source = `{\n  "counter": 0,\n  "tail": "${padding}😀"\n}`
      workspace.openExternalFile(uri, 'json', source)
      // A headless editor commits its whole source again.
      workspace.openExternalFile(uri, 'json', source.replace('"counter": 0', '"counter": 12'))
      await Promise.resolve()
      const update = sent.find(message => message.method === 'textDocument/didChange')!
      expect(update.params.contentChanges).toEqual([
        {
          range: { start: { line: 1, character: 13 }, end: { line: 1, character: 14 } },
          text: '12'
        }
      ])
      expect(workspace.getFile(uri)?.doc.toString()).toBe(
        source.replace('"counter": 0', '"counter": 12')
      )
      // An unchanged commit sends nothing.
      workspace.openExternalFile(uri, 'json', source.replace('"counter": 0', '"counter": 12'))
      await Promise.resolve()
      expect(sent.filter(message => message.method === 'textDocument/didChange')).toHaveLength(1)
    } finally {
      client.disconnect()
    }
  })
})

describe('IdeLspWorkspace URI index', () => {
  it('keeps getFile correct across open, middle drop, rename, and delete', async () => {
    const renameFile = vi.fn(async () => true)
    const deleteFile = vi.fn(async () => true)
    const client = mockLspClient()
    const workspace = new IdeLspWorkspace(client, {
      toProjectPath: uri => uri.replace('file://', ''),
      toFileUri: path => `file://${path}`,
      renameFile,
      deleteFile
    })

    const uris = Array.from({ length: 8 }, (_, index) => `file:///doc_${index}.json`)
    for (const uri of uris) workspace.openExternalFile(uri, 'json', '{}')
    expect(workspace.files).toHaveLength(8)
    for (const uri of uris) expect(workspace.getFile(uri)?.uri).toBe(uri)

    workspace.dropFile(uris[3]!)
    expect(workspace.getFile(uris[3]!)).toBeNull()
    expect(workspace.files).toHaveLength(7)
    for (const uri of uris) {
      if (uri === uris[3]) continue
      expect(workspace.getFile(uri)?.uri).toBe(uri)
    }

    expect(await workspace.renameFile(uris[1]!, 'file:///renamed.json')).toBe(true)
    expect(workspace.getFile(uris[1]!)).toBeNull()
    expect(workspace.getFile('file:///renamed.json')?.uri).toBe('file:///renamed.json')

    expect(await workspace.deleteFile(uris[6]!)).toBe(true)
    expect(workspace.getFile(uris[6]!)).toBeNull()
    expect(workspace.files.every(file => workspace.getFile(file.uri) === file)).toBe(true)
    expect(workspace.files).toHaveLength(6)
  })
})

describe('IdeLspWorkspace detached documents', () => {
  it('follows document changes made while no text view is attached', async () => {
    const client = mockLspClient()
    const workspace = new IdeLspWorkspace(client, {
      toProjectPath: uri => uri.replace('file://', ''),
      toFileUri: path => `file://${path}`
    })
    const first = new EditorView({ state: EditorState.create({ doc: 'old' }) })
    workspace.openFile('file:///one.json', 'json', first)
    workspace.closeFile('file:///one.json', first)

    // Another editor commits to the document resource while the tab is hidden.
    workspace.updateDetachedFile('/one.json', 'new')
    const reopened = new EditorView({ state: EditorState.create({ doc: 'new' }) })
    workspace.openFile('file:///one.json', 'json', reopened)
    await Promise.resolve()
    expect(reopened.state.doc.toString()).toBe('new')
    workspace.syncFiles()
    expect(workspace.getFile('file:///one.json')?.doc.toString()).toBe('new')

    // With a view attached, the view stays the only writer.
    workspace.updateDetachedFile('/one.json', 'ignored')
    expect(workspace.syncFiles()).toEqual([])
    expect(workspace.getFile('file:///one.json')?.doc.toString()).toBe('new')
    first.destroy()
    reopened.destroy()
  })
})
