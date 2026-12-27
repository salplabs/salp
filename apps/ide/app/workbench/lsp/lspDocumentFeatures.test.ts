import * as panels from '../codemirror/editorPanels'
import { LSPPlugin } from '@salpland/codemirror-lsp'
import { EditorState } from '@codemirror/state'
import type { EditorView } from '@codemirror/view'
import { describe, expect, it, vi } from 'vitest'
import {
  applyWorkspaceEdit,
  executeSalpCodeAction,
  prepareSalpRename,
  runSalpCodeAction,
  runSalpRename,
  salpCodeActionKeymap
} from './lspDocumentFeatures'

const withMapping = (run: (mapping: unknown) => Promise<boolean>) =>
  run({ mapPosition: (_uri: string, position: { character: number }) => position.character })

describe('LSP document features', () => {
  it('exposes a quick-fix keybinding and requests the active selection', async () => {
    const request = vi.fn().mockResolvedValue([])
    const plugin = {
      client: {
        serverCapabilities: { codeActionProvider: true },
        sync: vi.fn(),
        request,
        initializing: Promise.resolve(null)
      },
      uri: 'file:///pack/functions/main.mcfunction',
      toPosition: (offset: number) => ({ line: 0, character: offset }),
      reportError: vi.fn()
    }
    const view = {
      state: EditorState.create({ doc: 'function demo/start' }),
      dispatch: vi.fn()
    } as unknown as EditorView
    const getPlugin = vi.spyOn(LSPPlugin, 'get').mockReturnValue(plugin as never)

    try {
      expect(salpCodeActionKeymap).toEqual(
        expect.arrayContaining([expect.objectContaining({ key: 'Mod-.', preventDefault: true })])
      )
      expect(runSalpCodeAction(view)).toBe(true)
      await vi.waitFor(() => expect(request).toHaveBeenCalledOnce())
      expect(request).toHaveBeenCalledWith('textDocument/codeAction', {
        textDocument: { uri: plugin.uri },
        range: {
          start: { line: 0, character: 0 },
          end: { line: 0, character: 0 }
        },
        context: { diagnostics: [] }
      })
    } finally {
      getPlugin.mockRestore()
    }
  })

  it('uses prepareRename ranges and placeholders before opening rename UI', async () => {
    const plugin = {
      uri: 'file:///pack/functions/main.mcfunction',
      client: {
        serverCapabilities: { renameProvider: { prepareProvider: true } },
        sync: vi.fn(),
        request: vi.fn().mockResolvedValue({
          range: { start: { line: 0, character: 9 }, end: { line: 0, character: 19 } },
          placeholder: 'demo/start'
        }),
        withMapping: (run: (mapping: unknown) => Promise<unknown>) =>
          run({
            mapPosition: (_uri: string, position: { character: number }) => position.character
          })
      },
      toPosition: (offset: number) => ({ line: 0, character: offset })
    }
    const view = {
      state: EditorState.create({ doc: 'function demo/start', selection: { anchor: 12 } })
    } as unknown as EditorView

    await expect(prepareSalpRename(view, plugin as never)).resolves.toEqual({
      from: 9,
      to: 19,
      placeholder: 'demo/start'
    })
  })

  it('applies the preferred workspace edit through the IDE workspace', async () => {
    const updateFile = vi.fn()
    const request = vi.fn().mockResolvedValue([
      {
        title: 'Format mcfunction',
        edit: {
          changes: {
            'file:///pack/functions/main.mcfunction': [
              {
                range: {
                  start: { line: 0, character: 0 },
                  end: { line: 0, character: 1 }
                },
                newText: 'x'
              }
            ]
          }
        }
      }
    ])
    const plugin = {
      client: {
        serverCapabilities: { codeActionProvider: true },
        sync: vi.fn(),
        request,
        withMapping,
        workspace: {
          requestFile: vi.fn().mockResolvedValue({ doc: { length: 1, toString: () => 'x' } }),
          updateFile
        }
      },
      uri: 'file:///pack/functions/main.mcfunction',
      toPosition: (offset: number) => ({ line: 0, character: offset }),
      reportError: vi.fn()
    }
    const view = {
      state: EditorState.create({ doc: 'x' }),
      dispatch: vi.fn()
    } as unknown as EditorView
    const getPlugin = vi.spyOn(LSPPlugin, 'get').mockReturnValue(plugin as never)

    try {
      expect(runSalpCodeAction(view)).toBe(true)
      await vi.waitFor(() => expect(request).toHaveBeenCalledOnce())
      expect(updateFile).not.toHaveBeenCalled()
      await executeSalpCodeAction(view, plugin as never, (await request.mock.results[0]!.value)[0])
      expect(updateFile).toHaveBeenCalledWith(
        plugin.uri,
        expect.objectContaining({ userEvent: 'codeAction' })
      )
    } finally {
      getPlugin.mockRestore()
    }
  })

  it('applies document text edits and rename resource operations in order', async () => {
    const updateFile = vi.fn()
    const renameFile = vi.fn().mockResolvedValue(true)
    const client = {
      sync: vi.fn(),
      withMapping,
      workspace: {
        requestFile: vi.fn().mockResolvedValue({ doc: { length: 1, toString: () => 'x' } }),
        updateFile,
        renameFile
      }
    }

    await expect(
      applyWorkspaceEdit(client as never, {
        documentChanges: [
          {
            textDocument: { uri: 'file:///pack/functions/main.mcfunction' },
            edits: [
              {
                range: {
                  start: { line: 0, character: 0 },
                  end: { line: 0, character: 1 }
                },
                newText: 'renamed'
              }
            ]
          },
          {
            kind: 'rename',
            oldUri: 'file:///pack/functions/demo/start.mcfunction',
            newUri: 'file:///pack/functions/demo/renamed.mcfunction'
          }
        ]
      })
    ).resolves.toBe(true)
    expect(updateFile).toHaveBeenCalledOnce()
    expect(renameFile).toHaveBeenCalledWith(
      'file:///pack/functions/demo/start.mcfunction',
      'file:///pack/functions/demo/renamed.mcfunction'
    )
  })

  it('applies versioned quick fixes only to the synchronized editor document', async () => {
    const uri = 'file:///pack/BP/entities/item.yaml'
    const original = EditorState.create({ doc: 'value: true' })
    const view = { state: original }
    let hasView = true
    const file = {
      doc: original.doc,
      currentDoc: original.doc,
      version: 8,
      getView: () => (hasView ? view : null)
    }
    const updateFile = vi.fn()
    const client = {
      sync: vi.fn(),
      withMapping,
      workspace: {
        requestFile: vi.fn().mockResolvedValue(file),
        getFile: vi.fn().mockReturnValue(file),
        updateFile
      }
    }
    const edit = {
      documentChanges: [
        {
          textDocument: { uri, version: 8 },
          edits: [
            {
              range: { start: { line: 0, character: 7 }, end: { line: 0, character: 11 } },
              newText: "'true'"
            }
          ]
        }
      ]
    }
    view.state = original.update({ changes: { from: 7, to: 11, insert: 'false' } }).state
    await expect(applyWorkspaceEdit(client as never, edit)).resolves.toBe(false)
    expect(updateFile).not.toHaveBeenCalled()
    view.state = original
    file.version = 9
    await expect(applyWorkspaceEdit(client as never, edit)).resolves.toBe(false)
    file.version = 8
    hasView = false
    file.currentDoc = original.update({ changes: { from: 7, to: 11, insert: 'false' } }).state.doc
    await expect(applyWorkspaceEdit(client as never, edit)).resolves.toBe(false)
    file.currentDoc = original.doc
    await expect(applyWorkspaceEdit(client as never, edit)).resolves.toBe(true)
    expect(updateFile).toHaveBeenCalledExactlyOnceWith(uri, {
      changes: [{ from: 7, to: 11, insert: "'true'" }],
      userEvent: 'codeAction'
    })
  })

  it('validates mapped edits against pending local document changes', async () => {
    const updateFile = vi.fn()
    const client = {
      sync: vi.fn(),
      withMapping: (run: (mapping: unknown) => Promise<boolean>) =>
        run({
          mapPosition: (_uri: string, position: { character: number }) => position.character + 3
        }),
      workspace: {
        requestFile: vi.fn().mockResolvedValue({
          doc: EditorState.create({ doc: 'x' }).doc,
          getView: () => ({ state: EditorState.create({ doc: 'newx' }) })
        }),
        updateFile
      }
    }
    await expect(
      applyWorkspaceEdit(client as never, {
        changes: {
          'file:///pack/a.json': [
            {
              range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
              newText: 'y'
            }
          ]
        }
      })
    ).resolves.toBe(true)
    expect(updateFile).toHaveBeenCalledWith('file:///pack/a.json', {
      changes: [{ from: 3, to: 4, insert: 'y' }],
      userEvent: 'codeAction'
    })
  })

  it('preflights every file before applying a multi-file edit', async () => {
    const updateFile = vi.fn()
    const client = {
      sync: vi.fn(),
      withMapping,
      workspace: {
        requestFile: vi.fn(async (uri: string) =>
          uri.endsWith('missing.json') ? null : { doc: { length: 1, toString: () => 'x' } }
        ),
        updateFile
      }
    }
    const edit = () => ({
      range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
      newText: 'y'
    })

    await expect(
      applyWorkspaceEdit(client as never, {
        changes: {
          'file:///pack/one.json': [edit()],
          'file:///pack/missing.json': [edit()]
        }
      })
    ).resolves.toBe(false)
    expect(updateFile).not.toHaveBeenCalled()
  })

  it('starts every text prepare before any resolves and fail-closes without partial mutation', async () => {
    const updateFile = vi.fn()
    const sync = vi.fn()
    const uris = ['file:///pack/a.json', 'file:///pack/b.json', 'file:///pack/c.json'] as const
    const resolvers = new Map<
      string,
      (file: { doc: { length: number; toString: () => string } } | null) => void
    >()
    let started = 0
    const client = {
      sync,
      withMapping,
      workspace: {
        requestFile: vi.fn((uri: string) => {
          started += 1
          return new Promise<{ doc: { length: number; toString: () => string } } | null>(
            resolve => {
              resolvers.set(uri, resolve)
            }
          )
        }),
        updateFile
      }
    }
    const textEdit = {
      range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
      newText: 'y'
    }
    const pending = applyWorkspaceEdit(client as never, {
      changes: Object.fromEntries(uris.map(uri => [uri, [textEdit]]))
    })
    await vi.waitFor(() => expect(started).toBe(uris.length))
    expect(updateFile).not.toHaveBeenCalled()
    for (const uri of [...uris].reverse()) {
      resolvers.get(uri)!(
        uri.endsWith('b.json') ? null : { doc: { length: 1, toString: () => 'x' } }
      )
    }
    await expect(pending).resolves.toBe(false)
    expect(updateFile).not.toHaveBeenCalled()
    expect(sync).not.toHaveBeenCalled()
  })

  it('applies concurrent prepares in entry order before sequential resource ops', async () => {
    const updateFile = vi.fn()
    const renameFile = vi.fn().mockResolvedValue(true)
    const createFile = vi.fn().mockResolvedValue(true)
    const order: string[] = []
    const uris = ['file:///pack/a.json', 'file:///pack/b.json'] as const
    const resolvers = new Map<
      string,
      (file: { doc: { length: number; toString: () => string } }) => void
    >()
    let started = 0
    const client = {
      sync: vi.fn(),
      withMapping,
      workspace: {
        requestFile: vi.fn((uri: string) => {
          started += 1
          return new Promise<{ doc: { length: number; toString: () => string } }>(resolve => {
            resolvers.set(uri, resolve)
          })
        }),
        updateFile: vi.fn((uri: string, update: unknown) => {
          order.push(`update:${uri}`)
          updateFile(uri, update)
        }),
        renameFile: vi.fn(async (...args: [string, string]) => {
          order.push('rename')
          return renameFile(...args)
        }),
        createFile: vi.fn(async (...args: [string, unknown?]) => {
          order.push('create')
          return createFile(...args)
        })
      }
    }
    const textEdit = {
      range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
      newText: 'y'
    }
    const pending = applyWorkspaceEdit(client as never, {
      changes: {
        [uris[0]]: [textEdit],
        [uris[1]]: [textEdit]
      },
      documentChanges: [
        {
          kind: 'create',
          uri: 'file:///pack/new.json'
        },
        {
          kind: 'rename',
          oldUri: 'file:///pack/old.json',
          newUri: 'file:///pack/renamed.json'
        }
      ]
    })
    await vi.waitFor(() => expect(started).toBe(uris.length))
    expect(createFile).not.toHaveBeenCalled()
    expect(renameFile).not.toHaveBeenCalled()
    resolvers.get(uris[1])!({ doc: { length: 1, toString: () => 'x' } })
    resolvers.get(uris[0])!({ doc: { length: 1, toString: () => 'x' } })
    await expect(pending).resolves.toBe(true)
    expect(updateFile.mock.calls.map(call => call[0])).toEqual([...uris])
    expect(createFile).toHaveBeenCalledOnce()
    expect(renameFile).toHaveBeenCalledOnce()
    expect(order.filter(step => step === 'create' || step === 'rename')).toEqual([
      'create',
      'rename'
    ])
    expect(order.indexOf(`update:${uris[0]}`)).toBeLessThan(order.indexOf('create'))
  })

  it('bounds file loads and serializes repeated URIs', async () => {
    let active = 0
    let peak = 0
    const activeUris = new Set<string>()
    let duplicate = false
    const client = {
      sync: vi.fn(),
      withMapping,
      workspace: {
        requestFile: vi.fn(async (uri: string) => {
          if (activeUris.has(uri)) duplicate = true
          activeUris.add(uri)
          peak = Math.max(peak, ++active)
          await new Promise(resolve => setTimeout(resolve, 1))
          active--
          activeUris.delete(uri)
          return { doc: { length: 1, toString: () => 'x' } }
        }),
        updateFile: vi.fn()
      }
    }
    const textEdit = {
      range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
      newText: 'y'
    }
    const uris = Array.from({ length: 24 }, (_, index) => `file:///pack/${index}.json`)
    await expect(
      applyWorkspaceEdit(client as never, {
        changes: Object.fromEntries(uris.map(uri => [uri, [textEdit]])),
        documentChanges: [{ textDocument: { uri: uris[0]!, version: null }, edits: [textEdit] }]
      })
    ).resolves.toBe(true)
    expect(peak).toBeGreaterThan(1)
    expect(peak).toBeLessThanOrEqual(8)
    expect(duplicate).toBe(false)
  })

  it('applies create and delete resource operations', async () => {
    const createFile = vi.fn().mockResolvedValue(true)
    const deleteFile = vi.fn().mockResolvedValue(true)
    const client = {
      sync: vi.fn(),
      withMapping: (run: (mapping: unknown) => Promise<boolean>) => run({ mapPosition: vi.fn() }),
      workspace: { requestFile: vi.fn(), updateFile: vi.fn(), createFile, deleteFile }
    }

    await expect(
      applyWorkspaceEdit(client as never, {
        documentChanges: [
          { kind: 'create', uri: 'file:///pack/new.json' },
          { kind: 'delete', uri: 'file:///pack/old.json', options: { ignoreIfNotExists: true } }
        ]
      })
    ).resolves.toBe(true)
    expect(createFile).toHaveBeenCalledWith('file:///pack/new.json', undefined)
    expect(deleteFile).toHaveBeenCalledWith('file:///pack/old.json', { ignoreIfNotExists: true })
  })
})

it.each(['rename', 'code action'])('reports rejected edits from the %s UI', async kind => {
  const uri = 'file:///pack/a.json'
  const edit = {
    changes: {
      [uri]: [
        {
          range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
          newText: 'new'
        }
      ]
    }
  }
  const request = vi
    .fn()
    .mockResolvedValue(
      kind === 'rename'
        ? edit
        : [{ title: 'Fix', edit, command: { title: 'After', command: 'after' } }]
    )
  const plugin = {
    uri,
    toPosition: (character: number) => ({ line: 0, character }),
    reportError: vi.fn(),
    client: {
      serverCapabilities: { renameProvider: true, codeActionProvider: true },
      sync: vi.fn(),
      request,
      withMapping: (run: (mapping: unknown) => unknown) => run({}),
      workspace: { requestFile: vi.fn(async () => null) }
    }
  }
  const view = {
    state: EditorState.create({ doc: 'old', selection: { anchor: 1 } })
  } as unknown as EditorView
  const get = vi.spyOn(LSPPlugin, 'get').mockReturnValue(plugin as never)
  const prompt = vi.spyOn(panels, 'requestEditorPrompt').mockResolvedValue('new')
  const picker = vi
    .spyOn(panels, 'showEditorCodeActions')
    .mockImplementation((_view, actions) => actions[0]!.run())
  try {
    if (kind === 'rename') runSalpRename(view)
    else runSalpCodeAction(view)
    await vi.waitFor(() => expect(plugin.client.workspace.requestFile).toHaveBeenCalledWith(uri))
    expect(plugin.reportError).toHaveBeenCalledWith(
      kind === 'rename' ? 'Rename request failed' : 'Code action failed',
      expect.any(Error)
    )
    expect(request).toHaveBeenCalledTimes(1)
  } finally {
    get.mockRestore()
    prompt.mockRestore()
    picker.mockRestore()
  }
})

it.each([
  ['prefix', 'old', { from: 0, insert: 'other ' }],
  ['replacement', 'old', { from: 0, to: 3, insert: 'new' }],
  ['suffix', 'demo', { from: 4, insert: '.other' }],
  ['plugin switch', 'demo', { from: 0, insert: 'other ' }],
  ['first preparation', 'demo', { from: 4, insert: '.other' }],
  ['default behavior', 'demo', { from: 4, insert: '.other' }],
  ['no preparation', 'demo', { from: 4, insert: '.other' }],
  ['suffix', 'demo.greeting', { from: 13, insert: '.other' }]
] as const)(
  'keeps F2 tied to the prepared symbol across a %s edit of %s',
  async (edit, symbol, changes) => {
    const view = { state: EditorState.create({ doc: symbol + '=Hello', selection: { anchor: 1 } }) }
    const transaction = view.state.update({ changes, selection: { anchor: 0 } })
    const rename = vi.fn().mockResolvedValue(null)
    const request = (method: string, params: unknown) => {
      if (method !== 'textDocument/prepareRename') return rename(method, params)
      const text = view.state.doc.toString()
      if (edit === 'first preparation') view.state = transaction.state
      if (edit === 'plugin switch' && view.state === transaction.state)
        get.mockReturnValue({ ...plugin, uri: 'file:///pack/b.json' } as never)
      if (edit === 'default behavior') return Promise.resolve({ defaultBehavior: true })
      return Promise.resolve({
        start: { line: 0, character: text.lastIndexOf(' ') + 1 },
        end: { line: 0, character: text.indexOf('=') }
      })
    }
    const plugin = {
      uri: 'file:///pack/a.json',
      toPosition: (character: number) => ({ line: 0, character }),
      reportError: vi.fn(),
      client: {
        serverCapabilities: { renameProvider: { prepareProvider: edit !== 'no preparation' } },
        sync: vi.fn(),
        request,
        withMapping: (run: (mapping: unknown) => unknown) =>
          run({
            mapPosition: (_uri: string, pos: { character: number }) => pos.character,
            mapPos: (_uri: string, pos: number, assoc: number) =>
              transaction.changes.mapPos(pos, assoc)
          })
      }
    }
    const get = vi.spyOn(LSPPlugin, 'get').mockReturnValue(plugin as never)
    const prompt = vi.spyOn(panels, 'requestEditorPrompt').mockImplementation(async () => {
      view.state = transaction.state
      return 'renamed'
    })
    try {
      runSalpRename(view as unknown as EditorView)
      if (edit === 'plugin switch') {
        await vi.waitFor(() =>
          expect(get.mock.results.at(-1)?.value.uri).toBe('file:///pack/b.json')
        )
        expect(rename).not.toHaveBeenCalled()
        expect(plugin.reportError).not.toHaveBeenCalled()
        return
      }
      await vi.waitFor(() =>
        expect(rename.mock.calls.length + plugin.reportError.mock.calls.length).toBe(1)
      )
      if (edit === 'prefix') {
        expect(rename).toHaveBeenCalledWith(
          'textDocument/rename',
          expect.objectContaining({ position: { line: 0, character: 7 } })
        )
      } else {
        expect(rename).not.toHaveBeenCalled()
        expect(plugin.reportError).toHaveBeenCalledWith(
          'The symbol changed. Start the rename again.',
          expect.any(Error)
        )
      }
    } finally {
      get.mockRestore()
      prompt.mockRestore()
    }
  }
)
