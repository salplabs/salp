import {
  LSPPlugin,
  LSPRequestCancelledError,
  SALP_COMPLETION_TRIGGERS,
  createSalpLspCompletion,
  createSalpLspCompletionSource,
  positionCompletionDocumentation,
  serverCompletionSource,
  hasSnippetSession,
  nextSnippetStop,
  requestsCompletionRetrigger,
  shouldForceUnquotedJsonCompletion
} from '@salpland/codemirror-lsp'
import { EditorState, Transaction, type TransactionSpec } from '@codemirror/state'
import {
  CompletionContext,
  pickedCompletion,
  closeCompletion,
  startCompletion,
  type CompletionResult
} from '@codemirror/autocomplete'
import { Direction, type EditorView } from '@codemirror/view'
import { getIndentation } from '@codemirror/language'
import { describe, expect, it, vi } from 'vitest'
import { salpEditorSetup } from '../codemirror/editorSetup'
import { languageExtension } from '../codemirror/languageSupport'
import { isJsonDocumentPath } from './lspFormatting'

const salpLspCompletionSource = createSalpLspCompletionSource(isJsonDocumentPath)

function completionClient(request: ReturnType<typeof vi.fn>, triggerCharacters: string[] = []) {
  return {
    hasCapability: vi.fn().mockReturnValue(true),
    sync: vi.fn(),
    request,
    cancelRequest: vi.fn(),
    serverCapabilities: { completionProvider: { triggerCharacters } }
  }
}
function completionFixture(
  doc: string,
  response: unknown,
  cursor = doc.length,
  document = { uri: 'file:///pack/example.json', languageID: 'json' }
) {
  const request = vi.fn().mockResolvedValue(response)
  const plugin = {
    ...document,
    client: completionClient(request),
    toPosition: (position: number) => ({ line: 0, character: position }),
    reportError: vi.fn()
  } as unknown as LSPPlugin
  const getPlugin = vi.spyOn(LSPPlugin, 'get').mockReturnValue(plugin)
  let state = EditorState.create({
    doc,
    selection: { anchor: cursor },
    extensions: createSalpLspCompletion(isJsonDocumentPath)
  })
  const transactions: Transaction[] = []
  const view = {
    get state() {
      return state
    },
    dispatch: (...specs: (Transaction | TransactionSpec)[]) => {
      const transaction =
        specs[0] instanceof Transaction ? specs[0] : state.update(...(specs as TransactionSpec[]))
      transactions.push(transaction)
      state = transaction.state
    }
  } as unknown as EditorView
  return { view, request, transactions, restore: () => getPlugin.mockRestore() }
}

function applyResult(view: EditorView, result: CompletionResult) {
  const option = result.options[0]!
  if (typeof option.apply !== 'function') throw new Error('expected completion apply function')
  option.apply(view, option, result.from, result.to ?? view.state.selection.main.head)
}

describe('typed LSP completion facade', () => {
  it('ignores superseded responses without losing incomplete-list retriggers', async () => {
    const fixture = completionFixture('a', null)
    const older = Promise.withResolvers<unknown>()
    const newer = Promise.withResolvers<unknown>()
    fixture.request.mockReturnValueOnce(older.promise).mockReturnValueOnce(newer.promise)
    try {
      const context = () => new CompletionContext(fixture.view.state, 1, false, fixture.view)
      const first = serverCompletionSource(context())
      const second = serverCompletionSource(context())
      newer.resolve({ isIncomplete: true, items: [{ label: 'latest' }] })
      expect((await second)?.options[0]?.label).toBe('latest')
      older.resolve({ isIncomplete: false, items: [{ label: 'obsolete' }] })
      expect(await first).toBeNull()
      fixture.view.dispatch({
        changes: { from: 1, insert: 'b' },
        selection: { anchor: 2 },
        annotations: Transaction.userEvent.of('input.type')
      })
      await serverCompletionSource(
        new CompletionContext(fixture.view.state, 2, false, fixture.view)
      )
      expect(fixture.request.mock.calls[2]?.[1].context).toEqual({ triggerKind: 3 })
    } finally {
      fixture.restore()
    }
  })

  it.each([
    new LSPRequestCancelledError('textDocument/completion'),
    { code: -32801 },
    { code: -32800 }
  ])('silently drops expected completion cancellation (%j)', async error => {
    const fixture = completionFixture('a', null)
    fixture.request.mockRejectedValue(error)
    try {
      await expect(
        serverCompletionSource(new CompletionContext(fixture.view.state, 1, true, fixture.view))
      ).resolves.toBeNull()
    } finally {
      fixture.restore()
    }
  })

  it('preserves unexpected non-object failures instead of throwing a secondary TypeError', async () => {
    const fixture = completionFixture('a', null)
    fixture.request.mockRejectedValue('transport failure')
    try {
      await expect(
        serverCompletionSource(new CompletionContext(fixture.view.state, 1, true, fixture.view))
      ).rejects.toBe('transport failure')
    } finally {
      fixture.restore()
    }
  })

  it('applies a snippet and additional edits atomically with final tab-stop offsets', async () => {
    const fixture = completionFixture('fn', {
      items: [
        {
          label: 'fn',
          insertText: 'fn(${1:value})$0',
          insertTextFormat: 2,
          additionalTextEdits: [
            {
              range: { start: { line: 0, character: 2 }, end: { line: 0, character: 2 } },
              newText: '\nimport fn'
            }
          ]
        }
      ]
    })
    try {
      const result = await serverCompletionSource(
        new CompletionContext(fixture.view.state, 2, true, fixture.view)
      )
      applyResult(fixture.view, result!)
      expect(fixture.transactions).toHaveLength(1)
      expect(fixture.transactions[0]?.annotation(pickedCompletion)?.label).toBe('fn')
      expect(fixture.view.state.doc.toString()).toBe('fn(value)\nimport fn')
      expect(
        fixture.view.state.sliceDoc(
          fixture.view.state.selection.main.from,
          fixture.view.state.selection.main.to
        )
      ).toBe('value')
      expect(nextSnippetStop(fixture.view)).toBe(true)
      expect(fixture.view.state.selection.main.head).toBe(9)
    } finally {
      fixture.restore()
    }
  })

  it('closes a string being typed after the accepted text, keeping the cursor inside', async () => {
    const doc = '{"command": "tp'
    const fixture = completionFixture(doc, {
      items: [{ label: 'teleport', insertText: 'teleport$0"', insertTextFormat: 2 }]
    })
    try {
      const result = await serverCompletionSource(
        new CompletionContext(fixture.view.state, doc.length, true, fixture.view)
      )
      applyResult(fixture.view, result!)
      expect(fixture.view.state.doc.toString()).toBe('{"command": "teleport"')
      expect(fixture.view.state.selection.main.head).toBe('{"command": "teleport'.length)
    } finally {
      fixture.restore()
    }
  })

  it.each(['"ani', '{"ani'])(
    'replaces the opening quote of an unterminated JSON key (%s)',
    async doc => {
      const from = doc.indexOf('"')
      const fixture = completionFixture(doc, {
        items: [
          {
            label: 'animations',
            textEdit: {
              range: {
                start: { line: 0, character: from },
                end: { line: 0, character: doc.length }
              },
              newText: '"animations": '
            }
          }
        ]
      })
      try {
        const result = await salpLspCompletionSource(
          new CompletionContext(fixture.view.state, doc.length, true, fixture.view)
        )
        expect(result?.from).toBe(from + 1)
        applyResult(fixture.view, result!)
        expect(fixture.view.state.doc.toString()).toBe(doc.slice(0, from) + '"animations": ')
        expect(fixture.transactions[0]?.annotation(pickedCompletion)?.label).toBe('animations')
      } finally {
        fixture.restore()
      }
    }
  )

  it('maps a quoted replacement suffix and additional edits while the completion menu is filtered', async () => {
    const fixture = completionFixture(
      '"anSuffix"\n',
      {
        items: [
          {
            label: 'animations',
            textEdit: {
              range: { start: { line: 0, character: 0 }, end: { line: 0, character: 10 } },
              newText: '"animations": {}'
            },
            additionalTextEdits: [
              {
                range: { start: { line: 1, character: 0 }, end: { line: 1, character: 0 } },
                newText: '// imported'
              }
            ]
          }
        ]
      },
      3
    )
    try {
      startCompletion(fixture.view)
      let result = await salpLspCompletionSource(
        new CompletionContext(fixture.view.state, 3, true, fixture.view)
      )
      for (const text of ['i', 'm']) {
        const state = fixture.view.state
        const cursor = state.selection.main.head
        const transaction = state.update({
          changes: { from: cursor, insert: text },
          selection: { anchor: cursor + 1 },
          userEvent: 'input.type'
        })
        const { options } = result!
        result = result!.map!(result!, transaction.changes)
        expect(result!.options).toBe(options)
        fixture.view.dispatch(transaction)
      }
      applyResult(fixture.view, result!)
      expect(fixture.view.state.doc.toString()).toBe('"animations": {}\n// imported')
      expect(fixture.transactions.at(-1)?.annotation(pickedCompletion)?.label).toBe('animations')
    } finally {
      fixture.restore()
    }
  })

  const script = { uri: 'file:///pack/main.ts', languageID: 'typescript' }

  /** The item TypeScript offers for `[name]`, which replaces the text from `start` to `end`. */
  function bracketItem(name: string, access: string, start: number, end: number) {
    return {
      label: name,
      filterText: access + name,
      insertText: `[${name}]`,
      textEdit: {
        range: { start: { line: 0, character: start }, end: { line: 0, character: end } },
        newText: `[${name}]`
      }
    }
  }

  it('compares members with the text behind the dot although `[Symbol]` replaces the dot', async () => {
    for (const [doc, access, start] of [
      ['Math.ab', '.', 4],
      ['Math?.ab', '?.', 4]
    ] as const) {
      const end = start + access.length
      const items = [{ label: 'abs' }, bracketItem('Symbol', access, start, end), { label: 'E' }]
      const fixture = completionFixture(doc, { items }, doc.length, script)
      try {
        const result = await salpLspCompletionSource(
          new CompletionContext(fixture.view.state, doc.length, false, fixture.view)
        )
        expect(doc.slice(result!.from, result!.to)).toBe('ab')
        expect(result!.options.map(option => option.label)).toEqual(['abs', 'Symbol', 'E'])
        applyResult(fixture.view, result!)
        expect(fixture.view.state.doc.toString()).toBe(`Math${access}abs`)
      } finally {
        fixture.restore()
      }
    }
  })

  it('compares every item with its own text when they start at different places', async () => {
    const edit = (start: number, end: number, newText: string) => ({
      range: { start: { line: 0, character: start }, end: { line: 0, character: end } },
      newText
    })
    const imported = 'import { World$1 } from "@minecraft/server"'
    for (const [doc, item, labels] of [
      [
        'import W',
        { label: 'World', filterText: imported, textEdit: edit(0, 8, imported) },
        ['World$1 } from "@minecraft/server"', 'other']
      ],
      [
        'p.th',
        {
          label: 'selection',
          filterText: '(await p).selection',
          textEdit: edit(0, 4, '(await p).selection')
        },
        ['selection', 'other']
      ],
      ['s. fi', bracketItem('Symbol', '.', 1, 2), ['Symbol', 'other']]
    ] as const) {
      const fixture = completionFixture(
        doc,
        { items: [item, { label: 'other' }] },
        doc.length,
        script
      )
      try {
        const result = await salpLspCompletionSource(
          new CompletionContext(fixture.view.state, doc.length, true, fixture.view)
        )
        expect(doc.slice(result!.from, result!.to)).toBe(/\w+$/u.exec(doc)![0])
        expect(result!.options.map(option => option.label)).toEqual(labels)
        applyResult(fixture.view, result!)
        expect(fixture.view.state.doc.toString()).toContain(item.textEdit.newText)
      } finally {
        fixture.restore()
      }
    }
  })

  it('still replaces the dot when `[Symbol]` is accepted', async () => {
    const items = [bracketItem('Symbol', '.', 4, 5), { label: 'abs' }]
    const fixture = completionFixture('Math.', { items }, 5, script)
    try {
      const result = await salpLspCompletionSource(
        new CompletionContext(fixture.view.state, 5, true, fixture.view)
      )
      applyResult(fixture.view, result!)
      expect(fixture.view.state.doc.toString()).toBe('Math[Symbol]')
    } finally {
      fixture.restore()
    }
  })

  it('keeps the earliest start when an earlier item does not filter on the text up to the others', async () => {
    const range = { start: { line: 0, character: 0 }, end: { line: 0, character: 4 } }
    const items = [
      { label: 'animations', textEdit: { range, newText: '"animations": {}' } },
      { label: 'anchor' }
    ]
    const fixture = completionFixture('"an"', { items }, 3)
    try {
      const context = new CompletionContext(fixture.view.state, 3, true, fixture.view)
      const result = await serverCompletionSource(context)
      expect(result!.from).toBe(0)
      expect(result!.options.map(option => option.label)).toEqual(['animations', 'anchor'])
      const adapted = await salpLspCompletionSource(context)
      expect([adapted!.from, adapted!.to]).toEqual([1, 3])
    } finally {
      fixture.restore()
    }
  })

  it('keeps edit mappings independent when a speculative result branch is discarded', async () => {
    const fixture = completionFixture(
      'anSuffix\n',
      {
        items: [
          {
            label: 'animations',
            textEdit: {
              range: { start: { line: 0, character: 0 }, end: { line: 0, character: 8 } },
              newText: 'animations'
            },
            additionalTextEdits: [
              {
                range: { start: { line: 1, character: 0 }, end: { line: 1, character: 0 } },
                newText: '// import'
              }
            ]
          }
        ]
      },
      2
    )
    try {
      startCompletion(fixture.view)
      const original = await salpLspCompletionSource(
        new CompletionContext(fixture.view.state, 2, true, fixture.view)
      )
      const accepted = fixture.view.state.update({
        changes: { from: 2, insert: 'i' },
        userEvent: 'input.type'
      })
      const acceptedResult = original!.map!(original!, accepted.changes)!
      const discarded = fixture.view.state.update({
        changes: { from: 2, insert: 'longer' },
        userEvent: 'input.type'
      })
      original!.map!(original!, discarded.changes)
      fixture.view.dispatch(accepted)
      applyResult(fixture.view, acceptedResult)
      expect(fixture.view.state.doc.toString()).toBe('animations\n// import')
    } finally {
      fixture.restore()
    }
  })

  it('leaves the document alone when an option outlives its completion session', async () => {
    const fixture = completionFixture('an', { items: [{ label: 'animations' }] })
    try {
      startCompletion(fixture.view)
      const result = await salpLspCompletionSource(
        new CompletionContext(fixture.view.state, 2, true, fixture.view)
      )
      closeCompletion(fixture.view)
      fixture.view.dispatch({ changes: { from: 0, insert: 'replaced ' } })
      applyResult(fixture.view, result!)
      expect(fixture.view.state.doc.toString()).toBe('replaced an')
    } finally {
      fixture.restore()
    }
  })

  it.each([
    {
      name: 'an item InsertReplaceEdit',
      response: {
        items: [
          {
            label: 'fizz',
            textEdit: {
              insert: {
                start: { line: 0, character: 0 },
                end: { line: 0, character: 3 }
              },
              replace: {
                start: { line: 0, character: 0 },
                end: { line: 0, character: 6 }
              },
              newText: 'fizz'
            }
          }
        ]
      }
    },
    {
      name: 'a completion-list default range',
      response: {
        itemDefaults: {
          editRange: {
            insert: {
              start: { line: 0, character: 0 },
              end: { line: 0, character: 3 }
            },
            replace: {
              start: { line: 0, character: 0 },
              end: { line: 0, character: 6 }
            }
          }
        },
        items: [{ label: 'fizz', textEditText: 'fizz' }]
      }
    }
  ])('uses replace mode for $name', async ({ response }) => {
    const fixture = completionFixture('foobar', response, 3)
    try {
      const result = await serverCompletionSource(
        new CompletionContext(fixture.view.state, 3, true, fixture.view)
      )
      expect(result?.from).toBe(0)
      expect(result?.to).toBe(3)
      applyResult(fixture.view, result!)
      expect(fixture.view.state.doc.toString()).toBe('fizz')
    } finally {
      fixture.restore()
    }
  })

  it.each(['b', '1', '-', '$'])(
    're-triggers an incomplete completion list after typing %s',
    async typed => {
      const request = vi
        .fn()
        .mockResolvedValueOnce({ isIncomplete: true, items: [{ label: 'first' }] })
        .mockResolvedValueOnce({ isIncomplete: false, items: [{ label: 'final' }] })
      const plugin = {
        uri: 'file:///pack/example.molang',
        client: completionClient(request),
        toPosition: (position: number) => ({ line: 0, character: position })
      } as unknown as LSPPlugin
      const getPlugin = vi.spyOn(LSPPlugin, 'get').mockReturnValue(plugin)
      try {
        const first = EditorState.create({ doc: 'a' })
        await serverCompletionSource(new CompletionContext(first, 1, true, {} as EditorView))
        const second = EditorState.create({ doc: `a${typed}` })
        await serverCompletionSource(new CompletionContext(second, 2, false, {} as EditorView))
        expect(request.mock.calls[1]?.[1].context).toEqual({ triggerKind: 3 })
      } finally {
        getPlugin.mockRestore()
      }
    }
  )

  it('treats a repeated explicit request at the same cursor as a fresh invocation', async () => {
    const fixture = completionFixture('a', {
      isIncomplete: true,
      items: [{ label: 'apple' }]
    })
    try {
      const context = () => new CompletionContext(fixture.view.state, 1, true, fixture.view)
      await serverCompletionSource(context())
      await serverCompletionSource(context())
      expect(fixture.request.mock.calls[1]?.[1].context).toEqual({ triggerKind: 1 })
    } finally {
      fixture.restore()
    }
  })

  it('maps multiline edits and applies snippets, additional edits, and commands', async () => {
    const request = vi.fn().mockResolvedValue({
      items: [
        {
          label: 'fn',
          insertTextFormat: 2,
          textEdit: {
            range: { start: { line: 0, character: 0 }, end: { line: 1, character: 3 } },
            newText: 'fn(${1:value})'
          },
          additionalTextEdits: [
            {
              range: { start: { line: 2, character: 0 }, end: { line: 2, character: 0 } },
              newText: 'import fn\n'
            }
          ],
          command: { title: 'after', command: 'salp.afterCompletion' }
        }
      ]
    })
    const plugin = {
      uri: 'file:///pack/example.molang',
      client: completionClient(request),
      toPosition: (position: number) => ({ line: 0, character: position }),
      reportError: vi.fn()
    } as unknown as LSPPlugin
    const getPlugin = vi.spyOn(LSPPlugin, 'get').mockReturnValue(plugin)
    let state = EditorState.create({ doc: 'foo\nbar\n' })
    const view = {
      get state() {
        return state
      },
      dispatch: (...specs: TransactionSpec[]) => {
        state = state.update(...specs).state
      }
    } as unknown as EditorView
    try {
      const result = await serverCompletionSource(new CompletionContext(view.state, 3, true, view))
      expect(result?.from).toBe(0)
      // Filtering ends at the request cursor; the option owns its full
      // per-item replacement range through the suffix.
      expect(result?.to).toBe(3)
      applyResult(view, result!)
      expect(view.state.doc.toString()).toBe('fn(value)\nimport fn\n')
      await vi.waitFor(() =>
        expect(request).toHaveBeenCalledWith('workspace/executeCommand', {
          title: 'after',
          command: 'salp.afterCompletion'
        })
      )
    } finally {
      getPlugin.mockRestore()
    }
  })
})

function fakeView(clientWidth: number): EditorView {
  return {
    textDirection: Direction.LTR,
    dom: {
      ownerDocument: {
        documentElement: { clientWidth }
      }
    }
  } as unknown as EditorView
}

function positionWith(
  clientWidth: number,
  list: { left: number; top: number; right: number; bottom: number },
  spaceRightEdge: number
) {
  const view = fakeView(clientWidth)
  const space = { left: 0, top: 40, right: spaceRightEdge, bottom: 700 }
  const placement = positionCompletionDocumentation(view, list, space)
  if (!placement) throw new Error('expected a placement')
  return placement
}

describe('lspCompletion', () => {
  it('includes Salp structural trigger characters', () => {
    expect(SALP_COMPLETION_TRIGGERS).toContain('"')
    expect(SALP_COMPLETION_TRIGGERS).toContain('@')
    expect(SALP_COMPLETION_TRIGGERS).toContain('<')
    expect(SALP_COMPLETION_TRIGGERS).toContain('.')
    expect(SALP_COMPLETION_TRIGGERS).toContain('/')
    expect(SALP_COMPLETION_TRIGGERS).toContain(':')
    expect(SALP_COMPLETION_TRIGGERS).toContain(' ')
    expect(SALP_COMPLETION_TRIGGERS).toContain(',')
    expect(SALP_COMPLETION_TRIGGERS).toContain('[')
    expect(SALP_COMPLETION_TRIGGERS).toContain('{')
  })

  it('requests implicit completion inside an unfinished JSON key', async () => {
    const doc = '{"format_v'
    const fixture = completionFixture(doc, [{ label: 'format_version' }])
    try {
      const result = await salpLspCompletionSource(
        new CompletionContext(fixture.view.state, doc.length, false, fixture.view)
      )
      expect(result?.options[0]?.label).toBe('format_version')
    } finally {
      fixture.restore()
    }
  })

  it('requires an explicit JSON completion request immediately after a comma', async () => {
    const request = vi.fn().mockResolvedValue([
      {
        label: 'format_version',
        textEdit: {
          range: {
            start: { line: 0, character: 1 },
            end: { line: 0, character: 1 }
          },
          newText: '"format_version"'
        }
      }
    ])
    const client = completionClient(request, [','])
    const plugin = {
      uri: 'file:///pack/manifest.json',
      client,
      toPosition: vi.fn((pos: number) => ({ line: 0, character: pos }))
    } as unknown as LSPPlugin
    const getPlugin = vi.spyOn(LSPPlugin, 'get').mockReturnValue(plugin)

    try {
      const braceState = EditorState.create({ doc: '{' })
      const braceResult = await salpLspCompletionSource(
        new CompletionContext(braceState, 1, true, {} as EditorView)
      )
      expect(braceResult?.options[0]?.label).toBe('format_version')

      const commaState = EditorState.create({ doc: '{,' })
      const implicit = await salpLspCompletionSource(
        new CompletionContext(commaState, 2, false, {} as EditorView)
      )
      expect(implicit).toBeNull()

      const explicit = await salpLspCompletionSource(
        new CompletionContext(commaState, 2, true, {} as EditorView)
      )
      expect(explicit?.options[0]?.label).toBe('format_version')
      expect(request).toHaveBeenCalledWith(
        'textDocument/completion',
        expect.objectContaining({
          context: { triggerKind: 1 }
        })
      )
    } finally {
      getPlugin.mockRestore()
    }
  })

  it('requests Rust completions for numeric, hyphen, and Unicode prefixes', async () => {
    const request = vi.fn().mockResolvedValue([{ label: 'candidate' }])
    const client = completionClient(request)
    const plugin = {
      uri: 'file:///pack/data.json',
      client,
      toPosition: vi.fn((pos: number) => ({ line: 0, character: pos }))
    } as unknown as LSPPlugin
    const getPlugin = vi.spyOn(LSPPlugin, 'get').mockReturnValue(plugin)

    try {
      for (const prefix of ['1', '-', 'é']) {
        const state = EditorState.create({ doc: prefix })
        expect(
          shouldForceUnquotedJsonCompletion({ state, pos: prefix.length, explicit: false }, true)
        ).toBe(true)
        const result = await salpLspCompletionSource(
          new CompletionContext(state, prefix.length, false, {} as EditorView)
        )
        expect(result?.options[0]?.label).toBe('candidate')
      }
      expect(request).toHaveBeenCalledTimes(3)
      expect(request.mock.calls.every(([, params]) => params.context.triggerKind === 1)).toBe(true)
    } finally {
      getPlugin.mockRestore()
    }
  })

  it('uses structural triggers by language and ignores unrelated delimiters', async () => {
    const request = vi.fn().mockResolvedValue([{ label: 'candidate' }])
    const client = completionClient(request)
    const getPlugin = vi.spyOn(LSPPlugin, 'get')
    try {
      getPlugin.mockReturnValue({
        uri: 'file:///pack/example.mcfunction',
        languageID: 'mcfunction',
        client,
        toPosition: (position: number) => ({ line: 0, character: position })
      } as unknown as LSPPlugin)
      const mcfunction = EditorState.create({ doc: 'tp ' })
      await salpLspCompletionSource(new CompletionContext(mcfunction, 3, false, {} as EditorView))
      expect(request.mock.calls.at(-1)?.[1].context).toEqual({
        triggerKind: 2,
        triggerCharacter: ' '
      })

      const selector = EditorState.create({ doc: '@e[type=zombie,' })
      await salpLspCompletionSource(
        new CompletionContext(selector, selector.doc.length, false, {} as EditorView)
      )
      expect(request.mock.calls.at(-1)?.[1].context).toEqual({
        triggerKind: 2,
        triggerCharacter: ','
      })

      getPlugin.mockReturnValue({
        uri: 'file:///pack/example.molang',
        languageID: 'molang',
        client,
        toPosition: (position: number) => ({ line: 0, character: position })
      } as unknown as LSPPlugin)
      const molang = EditorState.create({ doc: 'math.' })
      await salpLspCompletionSource(new CompletionContext(molang, 5, false, {} as EditorView))
      expect(request.mock.calls.at(-1)?.[1].context).toEqual({
        triggerKind: 2,
        triggerCharacter: '.'
      })

      const whitespace = EditorState.create({ doc: 'math ' })
      expect(
        await salpLspCompletionSource(new CompletionContext(whitespace, 5, false, {} as EditorView))
      ).toBeNull()
      expect(request).toHaveBeenCalledTimes(3)
    } finally {
      getPlugin.mockRestore()
    }
  })

  it('re-triggers only items carrying the server triggerSuggest command', () => {
    const triggerSuggest = { title: 'Suggest', command: 'editor.action.triggerSuggest' }
    expect(requestsCompletionRetrigger({ label: 'property', command: triggerSuggest })).toBe(true)
    expect(requestsCompletionRetrigger({ label: 'property' })).toBe(false)
    expect(
      requestsCompletionRetrigger({
        label: 'other',
        command: { title: 'After', command: 'salp.afterCompletion' }
      })
    ).toBe(false)
  })

  it('expands LSP cursor hints and traverses the final cursor stop with Tab', async () => {
    let state = EditorState.create({ doc: '"f"', selection: { anchor: 2 } })
    const view = {
      get state() {
        return state
      },
      dispatch(transaction: unknown) {
        state =
          transaction && typeof transaction === 'object' && 'state' in transaction
            ? (transaction as { state: EditorState }).state
            : state.update(transaction as Parameters<typeof state.update>[0]).state
      }
    } as unknown as EditorView
    const client = {
      hasCapability: vi.fn().mockReturnValue(true),
      sync: vi.fn(),
      cancelRequest: vi.fn(),
      request: vi.fn().mockResolvedValue({
        items: [
          {
            label: 'format_version',
            textEdit: {
              range: {
                start: { line: 0, character: 0 },
                end: { line: 0, character: 3 }
              },
              newText: '"format_version": ${1:1.0}$0'
            },
            insertTextFormat: 2
          }
        ]
      })
    }
    const plugin = {
      uri: 'file:///workspace/BP/manifest.json',
      client,
      toPosition: (offset: number) => ({ line: 0, character: offset })
    } as unknown as LSPPlugin
    const getPlugin = vi.spyOn(LSPPlugin, 'get').mockReturnValue(plugin)

    try {
      const result = await salpLspCompletionSource(new CompletionContext(state, 2, true, view))
      const option = result?.options[0]
      expect(option && typeof option.apply === 'function').toBe(true)
      if (option && typeof option.apply === 'function') {
        option.apply(view, option, 0, 2)
      }

      expect(state.doc.toString()).toBe('"format_version": 1.0')
      expect(state.sliceDoc(state.selection.main.from, state.selection.main.to)).toBe('1.0')
      expect(hasSnippetSession(state)).toBe(true)
      expect(nextSnippetStop(view)).toBe(true)
      expect(state.selection.main.empty).toBe(true)
      expect(state.selection.main.head).toBe(state.doc.length)
    } finally {
      getPlugin.mockRestore()
    }
  })

  it('docks completion docs to the right when the editor has room', () => {
    const pos = positionWith(1200, { left: 100, top: 100, right: 420, bottom: 360 }, 800)
    expect(pos.class).toBe('cm-completionInfo-right')
    expect(pos.style).toContain('width: 374px')
  })

  it('docks completion docs below when the editor has no side room', () => {
    const pos = positionWith(1200, { left: 20, top: 100, right: 480, bottom: 300 }, 500)
    expect(pos.class).toBe('cm-completionInfo-below')
    expect(pos.style).toContain('max-height: min(40vh, 20rem, 394px)')
  })

  it('uses the extra room above the list when the lower edge is near the footer', () => {
    const pos = positionWith(1200, { left: 20, top: 250, right: 480, bottom: 570 }, 500)
    expect(pos.class).toBe('cm-completionInfo-above')
    expect(pos.style).toContain('max-height: min(40vh, 20rem, 204px)')
  })

  it('fits a stacked card inside an editor narrower than the usual minimum', () => {
    const pos = positionWith(1200, { left: 0, top: 100, right: 300, bottom: 250 }, 140)
    expect(pos.class).toBe('cm-completionInfo-below')
    expect(pos.style).toContain('width: 140px')
  })

  it('leaves no room for the card when the list fills the space', () => {
    const view = fakeView(1200)
    const space = { left: 0, top: 0, right: 300, bottom: 200 }
    const list = { left: 0, top: 0, right: 300, bottom: 200 }
    expect(positionCompletionDocumentation(view, list, space)).toBeNull()
  })

  it('ignores extra viewport width outside the editor', () => {
    // Viewport is wide (clientWidth 2000) but editor space ends at 500.
    const pos = positionWith(2000, { left: 100, top: 100, right: 420, bottom: 360 }, 500)
    expect(pos.class).toBe('cm-completionInfo-below')
  })
})

describe('JSON indent', () => {
  it('indents nested objects one tab past their space-indented opener', () => {
    const state = EditorState.create({
      doc: '{\n  "a": {\n',
      extensions: [salpEditorSetup(), languageExtension('json')]
    })
    // Two spaces followed by a tab advance to the next four-column tab stop.
    expect(getIndentation(state, state.doc.length)).toBe(4)
  })
})
