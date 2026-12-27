// @vitest-environment jsdom

import {
  acceptCompletion,
  completionStatus,
  currentCompletions,
  selectedCompletion,
  selectedCompletionIndex,
  startCompletion
} from '@codemirror/autocomplete'
import {
  EditorSelection,
  EditorState,
  type EditorStateConfig,
  StateEffect,
  Transaction
} from '@codemirror/state'
import { createSalpLspCompletion, LSPPlugin, serverCompletion } from '@salpland/codemirror-lsp'
import { EditorView } from '@codemirror/view'
import { describe, expect, it, vi } from 'vitest'
import { salpEditorSetup } from '../codemirror/editorSetup'
import { languageExtension } from '../codemirror/languageSupport'

// jsdom does not implement the Range geometry CodeMirror uses after the
// retriggered popup is measured.
Object.defineProperty(Range.prototype, 'getClientRects', {
  configurable: true,
  value: () => []
})

function pressKey(
  view: EditorView,
  key: string,
  init: Omit<KeyboardEventInit, 'key'> = {}
): KeyboardEvent {
  view.focus()
  const event = new KeyboardEvent('keydown', {
    key,
    bubbles: true,
    cancelable: true,
    ...init
  })
  view.contentDOM.dispatchEvent(event)
  return event
}

type TestCompletionItem = {
  label: string
  data?: unknown
  kind?: number
  filterText?: string
  insertTextFormat?: number
  textEdit?: {
    range: {
      start: { line: number; character: number }
      end: { line: number; character: number }
    }
    newText: string
  }
}

function createJsonCompletionHarness(options: {
  doc?: string
  cursor?: number
  items: TestCompletionItem[]
  isIncomplete?: boolean
  triggerCharacters?: string[]
  editorSetup?: boolean
  completion?: 'salp' | 'server'
  resolveDocumentation?: boolean
}) {
  const request = vi.fn().mockResolvedValue({
    isIncomplete: options.isIncomplete ?? false,
    items: options.items
  })
  const cancelRequest = vi.fn()
  const plugin = {
    uri: 'file:///pack/completion.json',
    languageID: 'json',
    client: {
      config: {},
      hasCapability: vi.fn().mockReturnValue(true),
      sync: vi.fn(),
      request,
      cancelRequest,
      serverCapabilities: {
        completionProvider: {
          triggerCharacters: options.triggerCharacters ?? [],
          resolveProvider: options.resolveDocumentation
        }
      }
    },
    docToHTML: (documentation: string) => documentation,
    toPosition: (position: number) => ({ line: 0, character: position })
  } as unknown as LSPPlugin
  return {
    request,
    cancelRequest,
    ...mountCompletion(plugin, {
      doc: options.doc ?? '',
      selection: { anchor: options.cursor ?? options.doc?.length ?? 0 },
      extensions: [
        options.editorSetup === false ? [] : salpEditorSetup(),
        languageExtension('json'),
        options.completion === 'server'
          ? serverCompletion({ override: true })
          : createSalpLspCompletion(() => true)
      ]
    })
  }
}

function mountCompletion(plugin: LSPPlugin, state: EditorStateConfig) {
  const getPlugin = vi.spyOn(LSPPlugin, 'get').mockReturnValue(plugin)
  const parent = document.createElement('div')
  document.body.append(parent)
  const view = new EditorView({ parent, state: EditorState.create(state) })
  return {
    view,
    cleanup() {
      view.destroy()
      parent.remove()
      getPlugin.mockRestore()
    }
  }
}

function createCompletionView({
  request,
  triggerCharacters = [],
  toPosition = (position: number) => ({ line: 0, character: position }),
  state,
  ...document
}: {
  uri: string
  languageID?: string
  request: ReturnType<typeof vi.fn>
  triggerCharacters?: string[]
  toPosition?: (position: number) => { line: number; character: number }
  state: EditorStateConfig
}) {
  const plugin = {
    ...document,
    client: {
      hasCapability: vi.fn().mockReturnValue(true),
      sync: vi.fn(),
      request,
      cancelRequest: vi.fn(),
      serverCapabilities: { completionProvider: { triggerCharacters } }
    },
    toPosition
  } as unknown as LSPPlugin
  return mountCompletion(plugin, state)
}

describe('completion activation latency', () => {
  const items = [
    {
      label: 'minecraft:entity',
      textEdit: {
        range: { start: { line: 0, character: 1 }, end: { line: 0, character: 2 } },
        newText: '"minecraft:entity"'
      }
    }
  ]
  const nextTask = () => new Promise(resolve => setTimeout(resolve, 0))

  it('requests a typed trigger on the next task', async () => {
    const harness = createJsonCompletionHarness({ doc: '{}', cursor: 1, items })
    try {
      harness.view.dispatch({
        changes: { from: 1, insert: '"' },
        selection: { anchor: 2 },
        annotations: Transaction.userEvent.of('input.type')
      })
      await nextTask()
      expect(harness.request).toHaveBeenCalledTimes(1)
    } finally {
      harness.cleanup()
    }
  })

  it('sends one request while a word is typed faster than the reply', async () => {
    let reply!: (value: unknown) => void
    const harness = createJsonCompletionHarness({ doc: '{""}', cursor: 2, items })
    harness.request.mockReturnValue(new Promise(resolve => (reply = resolve)))
    try {
      for (const [index, character] of [...'ent'].entries()) {
        harness.view.dispatch({
          changes: { from: 2 + index, insert: character },
          selection: { anchor: 3 + index },
          annotations: Transaction.userEvent.of('input.type')
        })
        await nextTask()
      }
      reply({ isIncomplete: false, items })
      await vi.waitFor(() => expect(currentCompletions(harness.view.state)).toHaveLength(1))
      expect(harness.request).toHaveBeenCalledTimes(1)
    } finally {
      harness.cleanup()
    }
  })
})

function mockCompletionGeometry() {
  const getRect = HTMLElement.prototype.getBoundingClientRect
  return vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
    this: HTMLElement
  ) {
    if (this.classList.contains('cm-editor')) return new DOMRect(0, 0, 900, 600)
    if (this.classList.contains('cm-tooltip-autocomplete')) return new DOMRect(50, 100, 400, 200)
    return getRect.call(this)
  })
}
describe('completion documentation panel', () => {
  it('stays by the list while scrolling and refreshes only for the current selection', async () => {
    const harness = createJsonCompletionHarness({
      items: ['alpha', 'beta', 'gamma', 'omega'].map(label => ({ label, data: label })),
      resolveDocumentation: true
    })
    const beta = Promise.withResolvers<{ documentation: string }>()
    const gamma = Promise.withResolvers<{ documentation: string }>()
    const options = harness.request.getMockImplementation()!
    const requested: string[] = []
    harness.request.mockImplementation((method: string, item: TestCompletionItem) => {
      if (method !== 'completionItem/resolve') return options()
      requested.push(item.label)
      if (item.label === 'beta') return beta.promise
      if (item.label === 'gamma') return gamma.promise
      return Promise.resolve({ documentation: '<p>Alpha documentation</p>' })
    })
    const geometry = mockCompletionGeometry()
    const panel = () => harness.view.dom.querySelector<HTMLElement>('.cm-completionInfo')
    const selected = () => harness.view.dom.querySelector('[role=option][aria-selected]')

    try {
      startCompletion(harness.view)
      await vi.waitFor(() => expect(panel()?.textContent).toBe('Alpha documentation'))
      const originalPanel = panel()!
      expect(selected()?.getAttribute('aria-describedby')).toBe(originalPanel.id)

      const list = harness.view.dom.querySelector<HTMLElement>('[role=listbox]')!
      const placement = originalPanel.style.cssText
      list.scrollTop = 100
      list.dispatchEvent(new Event('scroll'))
      await new Promise(requestAnimationFrame)
      expect(panel()).toBe(originalPanel)
      expect(panel()?.style.cssText).toBe(placement)

      pressKey(harness.view, 'ArrowDown')
      await vi.waitFor(() => expect(requested).toContain('beta'))
      pressKey(harness.view, 'ArrowDown')
      expect(panel()).toBe(originalPanel)
      expect(selected()?.hasAttribute('aria-describedby')).toBe(false)
      beta.resolve({ documentation: '<p>Stale documentation</p>' })
      await vi.waitFor(() => expect(requested).toContain('gamma'))
      expect(panel()?.textContent).toBe('Alpha documentation')
      // A slow load swaps the stale card for a loading placeholder.
      await vi.waitFor(() => expect(panel()?.textContent).toBe('Loading…'))
      expect(panel()?.querySelector('[role=status][aria-busy=true]')).not.toBeNull()
      gamma.resolve({ documentation: '<p>Gamma documentation</p>' })
      await vi.waitFor(() => expect(panel()?.textContent).toBe('Gamma documentation'))
      expect(panel()).toBe(originalPanel)
      expect(selected()?.getAttribute('aria-describedby')).toBe(originalPanel.id)

      pressKey(harness.view, 'Escape')
      expect(panel()).toBeNull()
    } finally {
      geometry.mockRestore()
      harness.cleanup()
    }
  })
})

describe('completion documentation across refetches', () => {
  it('keeps the card for the same item without resolving it again', async () => {
    const harness = createJsonCompletionHarness({
      doc: 'a',
      items: [{ label: 'apple', data: { id: 'apple' } }],
      isIncomplete: true,
      resolveDocumentation: true
    })
    const options = harness.request.getMockImplementation()!
    const resolves = vi.fn().mockResolvedValue({ documentation: '<p>Apple documentation</p>' })
    harness.request.mockImplementation((method: string, item: TestCompletionItem) =>
      method === 'completionItem/resolve' ? resolves(item) : options()
    )
    const geometry = mockCompletionGeometry()
    const panel = () => harness.view.dom.querySelector<HTMLElement>('.cm-completionInfo')

    try {
      startCompletion(harness.view)
      await vi.waitFor(() => expect(panel()?.textContent).toBe('Apple documentation'))
      const completions = harness.request.mock.calls.filter(
        ([method]) => method !== 'completionItem/resolve'
      ).length
      harness.view.dispatch({
        changes: { from: 1, insert: 'p' },
        selection: { anchor: 2 },
        annotations: Transaction.userEvent.of('input.type')
      })
      await vi.waitFor(() =>
        expect(
          harness.request.mock.calls.filter(([method]) => method !== 'completionItem/resolve')
            .length
        ).toBeGreaterThan(completions)
      )
      await new Promise(resolve => setTimeout(resolve, 150))
      expect(resolves).toHaveBeenCalledTimes(1)
      expect(panel()?.textContent).toBe('Apple documentation')
      expect(panel()?.inert).toBe(false)
    } finally {
      geometry.mockRestore()
      harness.cleanup()
    }
  })
})

describe('open completion menu filtering', () => {
  it('ignores an EditorState update that was computed and discarded before accepting', async () => {
    const harness = createJsonCompletionHarness({
      doc: '"ani"',
      cursor: 4,
      items: [
        {
          label: 'animations',
          textEdit: {
            range: { start: { line: 0, character: 0 }, end: { line: 0, character: 5 } },
            newText: '"animations"'
          }
        }
      ]
    })
    try {
      startCompletion(harness.view)
      await vi.waitFor(() => expect(currentCompletions(harness.view.state)).toHaveLength(1))
      harness.view.state.update({ changes: { from: 4, insert: 'long speculative change' } })
      expect(acceptCompletion(harness.view)).toBe(true)
      expect(harness.view.state.doc.toString()).toBe('"animations"')
      expect(harness.request).toHaveBeenCalledTimes(1)
    } finally {
      harness.cleanup()
    }
  })

  it('keeps Enter for line breaks after a JSON comma and opens completion explicitly', async () => {
    const harness = createJsonCompletionHarness({
      doc: '{ "format_version": "1.10.0"',
      cursor: 28,
      triggerCharacters: [','],
      items: [
        {
          label: 'minecraft:entity',
          kind: 10,
          textEdit: {
            range: {
              start: { line: 2, character: 1 },
              end: { line: 2, character: 1 }
            },
            newText: '"minecraft:entity": {}'
          }
        }
      ]
    })

    try {
      harness.view.dispatch({
        changes: { from: 28, insert: ',' },
        selection: { anchor: 29 },
        annotations: Transaction.userEvent.of('input.type')
      })
      pressKey(harness.view, 'Enter')
      await new Promise(resolve => setTimeout(resolve, 50))
      expect(harness.request).not.toHaveBeenCalled()
      expect(completionStatus(harness.view.state)).toBeNull()

      // VS Code waits for a quote or a word on the new line, so Enter keeps
      // inserting line breaks.
      pressKey(harness.view, 'Enter')
      expect(harness.view.state.doc.toString()).toBe('{ "format_version": "1.10.0",\n\n\t')
      expect(harness.request).not.toHaveBeenCalled()

      pressKey(harness.view, ' ', { ctrlKey: true })
      await vi.waitFor(() =>
        expect(currentCompletions(harness.view.state).map(item => item.displayLabel)).toEqual([
          'minecraft:entity'
        ])
      )
      expect(harness.request).toHaveBeenCalledWith(
        'textDocument/completion',
        expect.objectContaining({
          context: { triggerKind: 1 }
        })
      )
      expect(pressKey(harness.view, 'Enter').defaultPrevented).toBe(true)
      expect(harness.view.state.doc.toString()).toBe(
        '{ "format_version": "1.10.0",\n\n\t"minecraft:entity": {}'
      )
    } finally {
      harness.cleanup()
    }
  })

  it.each(['{', '['])('splits %s brackets on Enter instead of opening completion', async open => {
    const close = open === '{' ? '}' : ']'
    const harness = createJsonCompletionHarness({
      doc: `{"a": ${close}}`,
      cursor: 6,
      triggerCharacters: ['{', '['],
      items: [{ label: 'b', kind: 10 }]
    })

    try {
      harness.view.dispatch({
        changes: { from: 6, insert: open },
        selection: { anchor: 7 },
        annotations: Transaction.userEvent.of('input.type')
      })
      await new Promise(resolve => setTimeout(resolve, 50))
      expect(harness.request).not.toHaveBeenCalled()
      expect(completionStatus(harness.view.state)).toBeNull()

      pressKey(harness.view, 'Enter')
      expect(harness.view.state.doc.toString()).toBe(`{"a": ${open}\n\t\n${close}}`)
      expect(harness.view.state.selection.main.head).toBe(9)
      await new Promise(resolve => setTimeout(resolve, 50))
      expect(harness.request).not.toHaveBeenCalled()
    } finally {
      harness.cleanup()
    }
  })

  it('accepts the selected completion with Enter instead of inserting newlines', async () => {
    const request = vi.fn().mockResolvedValue({
      isIncomplete: false,
      items: [
        {
          label: 'format_version',
          kind: 10,
          textEdit: {
            range: {
              start: { line: 0, character: 0 },
              end: { line: 0, character: 0 }
            },
            newText: 'format_version'
          }
        }
      ]
    })
    const { view, cleanup } = createCompletionView({
      uri: 'file:///pack/entity.json',
      languageID: 'json',
      request,
      state: {
        extensions: [salpEditorSetup(), createSalpLspCompletion(() => true)]
      }
    })

    try {
      expect(startCompletion(view)).toBe(true)
      await vi.waitFor(() =>
        expect(currentCompletions(view.state).map(item => item.label)).toEqual(['format_version'])
      )
      expect(selectedCompletion(view.state)?.label).toBe('format_version')
      view.focus()
      const event = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })
      view.contentDOM.dispatchEvent(event)
      await vi.waitFor(() => expect(view.state.doc.toString()).toBe('format_version'))
    } finally {
      cleanup()
    }
  })

  it('opens entity root completion after typing an empty quoted property with tab indentation', async () => {
    const request = vi.fn().mockResolvedValue({
      isIncomplete: false,
      items: [
        {
          label: 'format_version',
          kind: 10,
          insertTextFormat: 2,
          textEdit: {
            range: {
              start: { line: 1, character: 1 },
              end: { line: 1, character: 3 }
            },
            newText: '"format_version": ${1:1}${0}'
          }
        }
      ]
    })
    const { view, cleanup } = createCompletionView({
      uri: 'file:///pack/entity.json',
      request,
      triggerCharacters: ['"'],
      toPosition: (position: number) => ({
        line: position < 2 ? 0 : 1,
        character: position < 2 ? position : position - 2
      }),
      state: {
        doc: '{\n\t',
        selection: { anchor: 3 },
        extensions: [
          salpEditorSetup(),
          languageExtension('json'),
          createSalpLspCompletion(() => true)
        ]
      }
    })

    try {
      view.dispatch({
        changes: { from: 3, insert: '""' },
        selection: { anchor: 4 },
        annotations: Transaction.userEvent.of('input.type')
      })
      await vi.waitFor(() =>
        expect(currentCompletions(view.state).map(item => item.label)).toEqual(['format_version'])
      )
      expect(request.mock.calls[0]?.[1].context).toEqual({
        triggerKind: 2,
        triggerCharacter: '"'
      })
    } finally {
      cleanup()
    }
  })

  it('uses the LSP JSON language ID when the document URI is virtualized', async () => {
    const request = vi.fn().mockResolvedValue({
      isIncomplete: false,
      items: [{ label: 'format_version', kind: 10 }]
    })
    const { view, cleanup } = createCompletionView({
      uri: 'file:///salp/workspace/entity#salp-expression/root',
      languageID: 'json',
      request,
      triggerCharacters: ['"'],
      state: {
        doc: '""',
        selection: { anchor: 1 },
        extensions: [createSalpLspCompletion(() => false)]
      }
    })

    try {
      view.dispatch({
        changes: { from: 1, insert: '"' },
        selection: { anchor: 2 },
        annotations: Transaction.userEvent.of('input.type')
      })
      await vi.waitFor(() =>
        expect(currentCompletions(view.state).map(item => item.label)).toEqual(['format_version'])
      )
      expect(request.mock.calls[0]?.[1].context).toEqual({
        triggerKind: 2,
        triggerCharacter: '"'
      })
    } finally {
      cleanup()
    }
  })

  it('filters an already-open complete LSP result as the user types', async () => {
    const request = vi.fn().mockResolvedValue({
      isIncomplete: false,
      items: [{ label: 'apple' }, { label: 'banana' }]
    })
    const { view, cleanup } = createCompletionView({
      uri: 'file:///pack/test.molang',
      request,
      state: {
        extensions: [createSalpLspCompletion(() => false)]
      }
    })

    try {
      expect(startCompletion(view)).toBe(true)
      await vi.waitFor(() =>
        expect(currentCompletions(view.state).map(item => item.label)).toEqual(['apple', 'banana'])
      )

      view.dispatch({
        changes: { from: 0, insert: 'b' },
        selection: { anchor: 1 },
        annotations: Transaction.userEvent.of('input.type')
      })
      await vi.waitFor(() =>
        expect(currentCompletions(view.state).map(item => item.label)).toEqual(['banana'])
      )

      view.dispatch({
        changes: { from: 1, insert: 'nn' },
        selection: { anchor: 3 },
        annotations: Transaction.userEvent.of('input.type')
      })
      await vi.waitFor(() =>
        expect(currentCompletions(view.state).map(item => item.label)).toEqual(['banana'])
      )
      expect(request).toHaveBeenCalledTimes(1)
    } finally {
      cleanup()
    }
  })

  it('keeps quoted JSON property completion open and filters inside the quotes', async () => {
    const request = vi.fn().mockResolvedValue({
      isIncomplete: false,
      items: [
        {
          label: 'animations',
          insertTextFormat: 2,
          textEdit: {
            range: {
              start: { line: 1, character: 2 },
              end: { line: 1, character: 4 }
            },
            newText: '"animations": ${0}'
          }
        },
        {
          label: 'is_experimental',
          insertTextFormat: 2,
          textEdit: {
            range: {
              start: { line: 1, character: 2 },
              end: { line: 1, character: 4 }
            },
            newText: '"is_experimental": false'
          }
        }
      ]
    })
    const { view, cleanup } = createCompletionView({
      uri: 'file:///pack/entity.json',
      request,
      triggerCharacters: ['"'],
      toPosition: (position: number) =>
        position <= 1
          ? { line: 0, character: position }
          : position <= 5
            ? { line: 1, character: position - 2 }
            : { line: 2, character: position - 6 },
      state: {
        doc: '{\n  ""\n}',
        selection: { anchor: 5 },
        extensions: [createSalpLspCompletion(() => true)]
      }
    })

    try {
      expect(startCompletion(view)).toBe(true)
      await vi.waitFor(() =>
        expect(currentCompletions(view.state).map(item => item.label)).toEqual([
          'animations',
          'is_experimental'
        ])
      )

      view.dispatch({
        changes: { from: 5, insert: 'a' },
        selection: { anchor: 6 },
        annotations: Transaction.userEvent.of('input.type')
      })
      await vi.waitFor(() =>
        expect(currentCompletions(view.state).map(item => item.label)).toEqual(['animations'])
      )
      expect(request).toHaveBeenCalledTimes(1)
    } finally {
      cleanup()
    }
  })

  it('re-requests quoted completions when the active result is incomplete', async () => {
    const request = vi
      .fn()
      .mockResolvedValueOnce({
        isIncomplete: true,
        items: [
          {
            label: 'animations',
            insertTextFormat: 2,
            textEdit: {
              range: {
                start: { line: 1, character: 2 },
                end: { line: 1, character: 4 }
              },
              newText: '"animations": ${0}'
            }
          }
        ]
      })
      .mockResolvedValueOnce({
        isIncomplete: false,
        items: [
          {
            label: 'animations',
            insertTextFormat: 2,
            textEdit: {
              range: {
                start: { line: 1, character: 2 },
                end: { line: 1, character: 5 }
              },
              newText: '"animations": ${0}'
            }
          }
        ]
      })
    const { view, cleanup } = createCompletionView({
      uri: 'file:///pack/entity.json',
      request,
      triggerCharacters: ['"'],
      toPosition: (position: number) => ({
        line: position <= 1 ? 0 : 1,
        character: position <= 1 ? position : position - 2
      }),
      state: {
        doc: '{\n  ""\n}',
        selection: { anchor: 5 },
        extensions: [createSalpLspCompletion(() => true)]
      }
    })

    try {
      expect(startCompletion(view)).toBe(true)
      await vi.waitFor(() =>
        expect(currentCompletions(view.state).map(item => item.label)).toEqual(['animations'])
      )

      view.dispatch({
        changes: { from: 5, insert: 'a' },
        selection: { anchor: 6 },
        annotations: Transaction.userEvent.of('input.type')
      })
      await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(2))
      expect(request.mock.calls[1]?.[1].context).toEqual({ triggerKind: 3 })
    } finally {
      cleanup()
    }
  })

  it.each([1, 2])(
    'reopens completion when the accepted item requests it (format %i)',
    async insertTextFormat => {
      const request = vi
        .fn()
        .mockResolvedValueOnce({
          isIncomplete: false,
          items: [
            {
              label: 'format_version',
              kind: 10,
              textEdit: {
                range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } },
                newText: insertTextFormat === 2 ? '"format_version": ${0}' : '"format_version": '
              },
              insertTextFormat,
              command: { title: 'Suggest', command: 'editor.action.triggerSuggest' }
            }
          ]
        })
        .mockResolvedValueOnce({
          isIncomplete: false,
          items: [{ label: '1.0' }]
        })
      const { view, cleanup } = createCompletionView({
        uri: 'file:///pack/manifest.json',
        languageID: 'json',
        request,
        state: { extensions: [createSalpLspCompletion(() => true)] }
      })

      try {
        expect(startCompletion(view)).toBe(true)
        await vi.waitFor(() =>
          expect(currentCompletions(view.state).map(item => item.label)).toEqual(['format_version'])
        )
        expect(selectedCompletion(view.state)?.label).toBe('format_version')
        view.focus()
        expect(acceptCompletion(view)).toBe(true)
        await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(2))
        // Reopening is handled by the editor, not sent back to the server.
        expect(request).not.toHaveBeenCalledWith('workspace/executeCommand', expect.anything())
        await vi.waitFor(() =>
          expect(currentCompletions(view.state).map(item => item.label)).toEqual(['1.0'])
        )
      } finally {
        cleanup()
      }
    }
  )
})

describe('VS Code completion keyboard contract', () => {
  it('does not trigger completion when a comma is typed inside a JSON string', async () => {
    const harness = createJsonCompletionHarness({
      doc: '{"value":"mine"}',
      cursor: 14,
      triggerCharacters: [','],
      items: [
        {
          label: 'mine,field',
          kind: 12,
          textEdit: {
            range: {
              start: { line: 0, character: 10 },
              end: { line: 0, character: 15 }
            },
            newText: 'mine,field'
          }
        }
      ]
    })

    try {
      harness.view.dispatch({
        changes: { from: 14, insert: ',' },
        selection: { anchor: 15 },
        annotations: Transaction.userEvent.of('input.type')
      })
      await new Promise(resolve => setTimeout(resolve, 50))
      expect(harness.request).not.toHaveBeenCalled()
      expect(currentCompletions(harness.view.state)).toHaveLength(0)
      expect(harness.view.state.doc.toString()).toBe('{"value":"mine,"}')
    } finally {
      harness.cleanup()
    }
  })

  it('navigates immediately and wraps arrow selection without moving the cursor', async () => {
    const items = Array.from({ length: 12 }, (_, index) => ({
      label: `option-${String(index).padStart(2, '0')}`,
      textEdit: {
        range: {
          start: { line: 0, character: 0 },
          end: { line: 0, character: 2 }
        },
        newText: `option-${String(index).padStart(2, '0')}`
      }
    }))
    const harness = createJsonCompletionHarness({ doc: 'op', cursor: 2, items })

    try {
      expect(startCompletion(harness.view)).toBe(true)
      await vi.waitFor(() => expect(currentCompletions(harness.view.state)).toHaveLength(12))
      expect(selectedCompletionIndex(harness.view.state)).toBe(0)

      pressKey(harness.view, 'ArrowUp')
      expect(selectedCompletionIndex(harness.view.state)).toBe(11)
      expect(harness.view.state.selection.main.head).toBe(2)

      pressKey(harness.view, 'ArrowDown')
      expect(selectedCompletionIndex(harness.view.state)).toBe(0)
      pressKey(harness.view, 'PageDown')
      expect(selectedCompletionIndex(harness.view.state)).toBe(10)
      pressKey(harness.view, 'PageUp')
      expect(selectedCompletionIndex(harness.view.state)).toBe(0)

      pressKey(harness.view, 'Escape')
      expect(completionStatus(harness.view.state)).toBeNull()
      expect(harness.view.state.doc.toString()).toBe('op')
    } finally {
      harness.cleanup()
    }
  })

  it('accepts the newly selected item on the next keydown', async () => {
    const harness = createJsonCompletionHarness({
      doc: 'a',
      cursor: 1,
      items: ['apple', 'apricot'].map(label => ({
        label,
        textEdit: {
          range: {
            start: { line: 0, character: 0 },
            end: { line: 0, character: 1 }
          },
          newText: label
        }
      }))
    })

    try {
      expect(startCompletion(harness.view)).toBe(true)
      await vi.waitFor(() => expect(currentCompletions(harness.view.state)).toHaveLength(2))
      pressKey(harness.view, 'ArrowDown')
      pressKey(harness.view, 'Enter')
      expect(harness.view.state.doc.toString()).toBe('apricot')
    } finally {
      harness.cleanup()
    }
  })

  it('opens explicitly with Ctrl-Space and consumes the browser shortcut', async () => {
    const harness = createJsonCompletionHarness({
      items: [{ label: 'format_version' }]
    })

    try {
      const event = pressKey(harness.view, ' ', { code: 'Space', ctrlKey: true })
      await vi.waitFor(() =>
        expect(currentCompletions(harness.view.state).map(item => item.label)).toEqual([
          'format_version'
        ])
      )
      expect(event.defaultPrevented).toBe(true)
      expect(harness.request.mock.calls[0]?.[1].context).toEqual({ triggerKind: 1 })
    } finally {
      harness.cleanup()
    }
  })

  it('restarts an in-flight completion request with Ctrl-Space', async () => {
    const harness = createJsonCompletionHarness({
      doc: 'a',
      cursor: 1,
      items: [{ label: 'apple' }]
    })
    let resolveFirst!: (value: unknown) => void
    harness.request
      .mockReturnValueOnce(
        new Promise(value => {
          resolveFirst = value
        })
      )
      .mockResolvedValueOnce({ isIncomplete: false, items: [{ label: 'about' }] })

    try {
      expect(startCompletion(harness.view)).toBe(true)
      await vi.waitFor(() => expect(completionStatus(harness.view.state)).toBe('pending'))
      await vi.waitFor(() => expect(harness.request).toHaveBeenCalledTimes(1))
      pressKey(harness.view, ' ', { code: 'Space', ctrlKey: true })
      expect(harness.cancelRequest).toHaveBeenCalledTimes(1)
      // The real client rejects immediately when cancelRequest is called. Let
      // this minimal mock settle its first transport promise the same way.
      resolveFirst(null)
      await vi.waitFor(() => expect(harness.request).toHaveBeenCalledTimes(2))
      expect(harness.request.mock.calls[1]?.[1].context).toEqual({ triggerKind: 1 })
      await vi.waitFor(() =>
        expect(currentCompletions(harness.view.state).map(item => item.label)).toEqual(['about'])
      )
    } finally {
      harness.cleanup()
    }
  })

  it.each(['Escape', 'blur'])('lets %s cancel a queued explicit restart', async action => {
    const harness = createJsonCompletionHarness({
      doc: 'a',
      cursor: 1,
      items: [{ label: 'apple' }]
    })
    const { promise, resolve } = Promise.withResolvers<unknown>()
    harness.request.mockReturnValueOnce(promise)

    try {
      expect(startCompletion(harness.view)).toBe(true)
      await vi.waitFor(() => expect(harness.request).toHaveBeenCalledTimes(1))
      pressKey(harness.view, ' ', { code: 'Space', ctrlKey: true })
      if (action === 'Escape') pressKey(harness.view, 'Escape')
      else {
        expect(completionStatus(harness.view.state)).toBeNull()
        harness.view.contentDOM.blur()
      }
      resolve(null)
      await new Promise(resolveTimer => setTimeout(resolveTimer, 75))
      expect(harness.request).toHaveBeenCalledTimes(1)
      expect(completionStatus(harness.view.state)).toBeNull()
    } finally {
      harness.cleanup()
    }
  })

  it.each(['Ctrl-Space', 'the public explicit command'])(
    'lets %s override a queued trigger-character refresh',
    async action => {
      const harness = createJsonCompletionHarness({
        doc: '{"value":"query"}',
        cursor: 15,
        triggerCharacters: ['.'],
        items: [{ label: 'query.member' }]
      })

      try {
        expect(startCompletion(harness.view)).toBe(true)
        await vi.waitFor(() => expect(currentCompletions(harness.view.state)).toHaveLength(1))
        harness.view.dispatch({
          changes: { from: 15, insert: '.' },
          selection: { anchor: 16 },
          annotations: Transaction.userEvent.of('input.type')
        })
        if (action === 'Ctrl-Space') pressKey(harness.view, ' ', { code: 'Space', ctrlKey: true })
        else expect(startCompletion(harness.view)).toBe(true)
        await vi.waitFor(() => expect(harness.request).toHaveBeenCalledTimes(2))
        expect(harness.request.mock.calls[1]?.[1].context).toEqual({ triggerKind: 1 })
      } finally {
        harness.cleanup()
      }
    }
  )

  it('treats the public explicit command as invoked during an incomplete continuation', async () => {
    const harness = createJsonCompletionHarness({
      doc: 'a',
      cursor: 1,
      isIncomplete: true,
      items: [{ label: 'apple' }]
    })

    try {
      expect(startCompletion(harness.view)).toBe(true)
      await vi.waitFor(() => expect(currentCompletions(harness.view.state)).toHaveLength(1))
      harness.view.dispatch({
        changes: { from: 1, insert: 'p' },
        selection: { anchor: 2 },
        annotations: Transaction.userEvent.of('input.type')
      })
      expect(startCompletion(harness.view)).toBe(true)
      await vi.waitFor(() => expect(harness.request).toHaveBeenCalledTimes(2))
      expect(harness.request.mock.calls[1]?.[1].context).toEqual({ triggerKind: 1 })
    } finally {
      harness.cleanup()
    }
  })

  it('does not treat an unrelated boolean effect as an explicit pending restart', async () => {
    const harness = createJsonCompletionHarness({
      doc: 'a',
      cursor: 1,
      isIncomplete: true,
      items: [{ label: 'apple' }]
    })
    const unrelatedEffect = StateEffect.define<boolean>()
    let resolveContinuation!: (value: unknown) => void
    harness.request
      .mockResolvedValueOnce({ isIncomplete: true, items: [{ label: 'apple' }] })
      .mockReturnValueOnce(
        new Promise(value => {
          resolveContinuation = value
        })
      )
      .mockResolvedValueOnce({ isIncomplete: false, items: [{ label: 'apple' }] })

    try {
      expect(startCompletion(harness.view)).toBe(true)
      await vi.waitFor(() => expect(currentCompletions(harness.view.state)).toHaveLength(1))
      harness.view.dispatch({
        changes: { from: 1, insert: 'p' },
        selection: { anchor: 2 },
        annotations: Transaction.userEvent.of('input.type')
      })
      await vi.waitFor(() => expect(harness.request).toHaveBeenCalledTimes(2))
      await vi.waitFor(() => expect(completionStatus(harness.view.state)).toBe('pending'))
      harness.view.dispatch({ effects: unrelatedEffect.of(true) })
      resolveContinuation({ isIncomplete: true, items: [{ label: 'apple' }] })
      await vi.waitFor(() => expect(completionStatus(harness.view.state)).toBe('active'))

      harness.view.dispatch({
        changes: { from: 2, insert: 'p' },
        selection: { anchor: 3 },
        annotations: Transaction.userEvent.of('input.type')
      })
      await vi.waitFor(() => expect(harness.request).toHaveBeenCalledTimes(3))
      expect(harness.request.mock.calls[2]?.[1].context).toEqual({ triggerKind: 3 })
    } finally {
      harness.cleanup()
    }
  })

  it('isolates queued trigger state when one extension is reused by split views', async () => {
    const requestA = vi.fn().mockResolvedValue({
      isIncomplete: false,
      items: [{ label: 'query.member' }]
    })
    const requestB = vi.fn().mockResolvedValue({
      isIncomplete: false,
      items: [{ label: 'query.other' }]
    })
    const plugin = (request: typeof requestA) =>
      ({
        uri: 'file:///pack/shared.json',
        languageID: 'json',
        client: {
          hasCapability: vi.fn().mockReturnValue(true),
          sync: vi.fn(),
          request,
          cancelRequest: vi.fn(),
          serverCapabilities: { completionProvider: { triggerCharacters: ['.'] } }
        },
        toPosition: (position: number) => ({ line: 0, character: position })
      }) as unknown as LSPPlugin
    const pluginA = plugin(requestA)
    const pluginB = plugin(requestB)
    const sharedCompletion = createSalpLspCompletion(() => true)
    const parentA = document.createElement('div')
    const parentB = document.createElement('div')
    document.body.append(parentA, parentB)
    const makeState = () =>
      EditorState.create({
        doc: '{"value":"query"}',
        selection: { anchor: 15 },
        extensions: [salpEditorSetup(), languageExtension('json'), sharedCompletion]
      })
    const viewA = new EditorView({ parent: parentA, state: makeState() })
    const viewB = new EditorView({ parent: parentB, state: makeState() })
    const getPlugin = vi.spyOn(LSPPlugin, 'get').mockImplementation(view => {
      return view === viewA ? pluginA : view === viewB ? pluginB : null
    })

    try {
      expect(startCompletion(viewA)).toBe(true)
      expect(startCompletion(viewB)).toBe(true)
      await vi.waitFor(() => expect(requestA).toHaveBeenCalledTimes(1))
      await vi.waitFor(() => expect(requestB).toHaveBeenCalledTimes(1))
      viewA.dispatch({
        changes: { from: 15, insert: '.' },
        selection: { anchor: 16 },
        annotations: Transaction.userEvent.of('input.type')
      })
      viewB.contentDOM.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: ' ',
          code: 'Space',
          ctrlKey: true,
          bubbles: true,
          cancelable: true
        })
      )
      await vi.waitFor(() => expect(requestA).toHaveBeenCalledTimes(2))
      expect(requestA.mock.calls[1]?.[1].context).toEqual({
        triggerKind: 2,
        triggerCharacter: '.'
      })
    } finally {
      viewA.destroy()
      viewB.destroy()
      parentA.remove()
      parentB.remove()
      getPlugin.mockRestore()
    }
  })

  it('keeps Escape closed when a pending response arrives late', async () => {
    const harness = createJsonCompletionHarness({
      items: [{ label: 'format_version' }]
    })
    let resolve!: (value: unknown) => void
    harness.request.mockReturnValueOnce(
      new Promise(value => {
        resolve = value
      })
    )

    try {
      expect(startCompletion(harness.view)).toBe(true)
      await vi.waitFor(() => expect(completionStatus(harness.view.state)).toBe('pending'))
      await vi.waitFor(() => expect(harness.request).toHaveBeenCalledTimes(1))
      pressKey(harness.view, 'Escape')
      expect(completionStatus(harness.view.state)).toBeNull()
      expect(harness.cancelRequest).toHaveBeenCalledTimes(1)

      resolve({ isIncomplete: false, items: [{ label: 'format_version' }] })
      await Promise.resolve()
      await Promise.resolve()
      expect(completionStatus(harness.view.state)).toBeNull()
      expect(harness.view.state.doc.length).toBe(0)
    } finally {
      harness.cleanup()
    }
  })

  it('cancels a pending request on blur without reopening from a late incomplete response', async () => {
    const harness = createJsonCompletionHarness({
      doc: 'a',
      cursor: 1,
      items: [{ label: 'apple' }]
    })
    let resolve!: (value: unknown) => void
    harness.request.mockReturnValueOnce(
      new Promise(value => {
        resolve = value
      })
    )

    try {
      harness.view.focus()
      expect(startCompletion(harness.view)).toBe(true)
      await vi.waitFor(() => expect(harness.request).toHaveBeenCalledTimes(1))
      harness.view.contentDOM.blur()
      await vi.waitFor(() => expect(completionStatus(harness.view.state)).toBeNull())
      expect(harness.cancelRequest).toHaveBeenCalledTimes(1)

      resolve({ isIncomplete: true, items: [{ label: 'apple' }] })
      await new Promise(resolve => setTimeout(resolve, 0))
      expect(completionStatus(harness.view.state)).toBeNull()
      expect(currentCompletions(harness.view.state)).toEqual([])
    } finally {
      harness.cleanup()
    }
  })

  it('keeps completion open when focus moves into its tooltip', async () => {
    const harness = createJsonCompletionHarness({
      items: [{ label: 'format_version' }]
    })

    try {
      expect(startCompletion(harness.view)).toBe(true)
      await vi.waitFor(() => expect(completionStatus(harness.view.state)).toBe('active'))
      const tooltip = harness.view.dom.querySelector<HTMLElement>('.cm-tooltip-autocomplete')
      expect(tooltip).not.toBeNull()
      harness.view.contentDOM.dispatchEvent(
        new FocusEvent('blur', {
          bubbles: true,
          relatedTarget: tooltip
        })
      )
      await new Promise(resolve => setTimeout(resolve, 20))
      expect(completionStatus(harness.view.state)).toBe('active')
    } finally {
      harness.cleanup()
    }
  })

  function pendingMemberRefresh() {
    const item = {
      label: 'query.member',
      textEdit: {
        range: {
          start: { line: 0, character: 10 },
          end: { line: 0, character: 15 }
        },
        newText: 'query.member'
      }
    }
    const harness = createJsonCompletionHarness({
      doc: '{"value":"query"}',
      cursor: 15,
      triggerCharacters: ['.'],
      items: [item]
    })
    const refresh = Promise.withResolvers<unknown>()
    harness.request
      .mockResolvedValueOnce({ isIncomplete: false, items: [item] })
      .mockReturnValueOnce(refresh.promise)
    return { item, harness, resolveRefresh: refresh.resolve }
  }

  it('keeps a pending refresh open when focus moves into its existing tooltip', async () => {
    const { item, harness, resolveRefresh } = pendingMemberRefresh()

    try {
      harness.view.focus()
      expect(startCompletion(harness.view)).toBe(true)
      await vi.waitFor(() => expect(completionStatus(harness.view.state)).toBe('active'))
      harness.view.dispatch({
        changes: { from: 15, insert: '.' },
        selection: { anchor: 16 },
        annotations: Transaction.userEvent.of('input.type')
      })
      await vi.waitFor(() => expect(completionStatus(harness.view.state)).toBe('pending'))
      const tooltip = harness.view.dom.querySelector<HTMLElement>('.cm-tooltip-autocomplete')
      expect(tooltip).not.toBeNull()
      harness.view.contentDOM.dispatchEvent(
        new FocusEvent('blur', {
          bubbles: true,
          relatedTarget: tooltip
        })
      )
      await new Promise(resolve => setTimeout(resolve, 20))
      expect(completionStatus(harness.view.state)).toBe('pending')
      resolveRefresh({ isIncomplete: false, items: [item] })
    } finally {
      harness.cleanup()
    }
  })

  it.each(['ArrowDown', 'ArrowUp', 'PageDown', 'PageUp', 'Enter', 'Tab'])(
    'keeps %s owned while a visible completion popup is refreshing',
    async key => {
      const { harness, resolveRefresh } = pendingMemberRefresh()

      try {
        expect(startCompletion(harness.view)).toBe(true)
        await vi.waitFor(() => expect(completionStatus(harness.view.state)).toBe('active'))
        harness.view.dispatch({
          changes: { from: 15, insert: '.' },
          selection: { anchor: 16 },
          annotations: Transaction.userEvent.of('input.type')
        })
        await vi.waitFor(() => expect(completionStatus(harness.view.state)).toBe('pending'))
        await vi.waitFor(() =>
          expect(harness.view.dom.querySelector('.cm-tooltip-autocomplete')).not.toBeNull()
        )
        const before = harness.view.state.doc.toString()
        const selection = harness.view.state.selection
        const event = pressKey(harness.view, key)

        expect(event.defaultPrevented).toBe(true)
        expect(harness.view.state.doc.toString()).toBe(before)
        expect(harness.view.state.selection.eq(selection)).toBe(true)
        expect(completionStatus(harness.view.state)).toBe('pending')
        resolveRefresh(null)
      } finally {
        harness.cleanup()
      }
    }
  )

  it('cancels a queued structural retrigger when Escape dismisses it', async () => {
    const harness = createJsonCompletionHarness({
      items: [
        {
          label: 'format_version',
          kind: 10,
          textEdit: {
            range: {
              start: { line: 0, character: 0 },
              end: { line: 0, character: 0 }
            },
            newText: '"format_version": '
          }
        }
      ]
    })

    try {
      expect(startCompletion(harness.view)).toBe(true)
      await vi.waitFor(() => expect(currentCompletions(harness.view.state)).toHaveLength(1))
      pressKey(harness.view, 'Enter')
      pressKey(harness.view, 'Escape')
      await new Promise(resolve => setTimeout(resolve, 75))
      expect(harness.request).toHaveBeenCalledTimes(1)

      const cursor = harness.view.state.selection.main.head
      harness.view.dispatch({
        changes: { from: cursor, insert: '?' },
        selection: { anchor: cursor + 1 },
        annotations: Transaction.userEvent.of('input.type')
      })
      await new Promise(resolve => setTimeout(resolve, 75))
      expect(harness.request).toHaveBeenCalledTimes(1)
      expect(completionStatus(harness.view.state)).toBeNull()
    } finally {
      harness.cleanup()
    }
  })

  it('starts a fresh completion session after dismissing an incomplete list', async () => {
    const harness = createJsonCompletionHarness({
      doc: 'a',
      cursor: 1,
      isIncomplete: true,
      items: [
        {
          label: 'apple',
          textEdit: {
            range: {
              start: { line: 0, character: 0 },
              end: { line: 0, character: 2 }
            },
            newText: 'apple'
          }
        }
      ]
    })

    try {
      expect(startCompletion(harness.view)).toBe(true)
      await vi.waitFor(() => expect(currentCompletions(harness.view.state)).toHaveLength(1))
      pressKey(harness.view, 'Escape')
      harness.view.dispatch({
        changes: { from: 1, insert: 'p' },
        selection: { anchor: 2 },
        annotations: Transaction.userEvent.of('input.type')
      })
      await vi.waitFor(() => expect(harness.request).toHaveBeenCalledTimes(2))
      expect(harness.request.mock.calls[1]?.[1].context).toEqual({ triggerKind: 1 })
    } finally {
      harness.cleanup()
    }
  })

  it('uses Tab for the open suggestion, then for snippet fields', async () => {
    const harness = createJsonCompletionHarness({
      doc: 'ca',
      cursor: 2,
      items: [
        {
          label: 'call',
          insertTextFormat: 2,
          textEdit: {
            range: {
              start: { line: 0, character: 0 },
              end: { line: 0, character: 2 }
            },
            newText: 'call(${1:value}, ${2:other})${0}'
          }
        }
      ]
    })

    try {
      expect(startCompletion(harness.view)).toBe(true)
      await vi.waitFor(() => expect(currentCompletions(harness.view.state)).toHaveLength(1))
      pressKey(harness.view, 'Tab')
      expect(harness.view.state.doc.toString()).toBe('call(value, other)')
      expect(
        harness.view.state.sliceDoc(
          harness.view.state.selection.main.from,
          harness.view.state.selection.main.to
        )
      ).toBe('value')

      pressKey(harness.view, 'Tab')
      expect(
        harness.view.state.sliceDoc(
          harness.view.state.selection.main.from,
          harness.view.state.selection.main.to
        )
      ).toBe('other')
      pressKey(harness.view, 'Tab', { shiftKey: true })
      expect(
        harness.view.state.sliceDoc(
          harness.view.state.selection.main.from,
          harness.view.state.selection.main.to
        )
      ).toBe('value')
    } finally {
      harness.cleanup()
    }
  })

  it('falls through to editor indentation when no suggestion or snippet is active', () => {
    const harness = createJsonCompletionHarness({
      doc: 'value',
      cursor: 0,
      items: []
    })

    try {
      pressKey(harness.view, 'Tab')
      expect(harness.view.state.doc.toString()).toMatch(/^\s+value$/u)
    } finally {
      harness.cleanup()
    }
  })

  it('lets navigation choose an explicitly requested suggestion on the line after a comma', async () => {
    const harness = createJsonCompletionHarness({
      doc: '{"a": 1,',
      cursor: 8,
      triggerCharacters: [','],
      items: ['"b": 2', '"c": 3'].map((newText, index) => ({
        label: index === 0 ? 'b' : 'c',
        kind: 10,
        textEdit: {
          range: {
            start: { line: 1, character: 1 },
            end: { line: 1, character: 1 }
          },
          newText
        }
      }))
    })

    try {
      pressKey(harness.view, 'Enter')
      pressKey(harness.view, ' ', { ctrlKey: true })
      await vi.waitFor(() => expect(currentCompletions(harness.view.state)).toHaveLength(2))
      pressKey(harness.view, 'ArrowDown')
      pressKey(harness.view, 'Enter')
      expect(harness.view.state.doc.toString()).toBe('{"a": 1,\n\t"c": 3')
    } finally {
      harness.cleanup()
    }
  })
})

describe('package server completion integration', () => {
  it.each(['Enter', 'Tab'])('accepts immediately with %s', async key => {
    const harness = createJsonCompletionHarness({
      doc: 'a',
      cursor: 1,
      editorSetup: false,
      completion: 'server',
      items: [
        {
          label: 'apple',
          textEdit: {
            range: {
              start: { line: 0, character: 0 },
              end: { line: 0, character: 1 }
            },
            newText: 'apple'
          }
        }
      ]
    })

    try {
      expect(startCompletion(harness.view)).toBe(true)
      await vi.waitFor(() => expect(currentCompletions(harness.view.state)).toHaveLength(1))
      const event = pressKey(harness.view, key)
      expect(event.defaultPrevented).toBe(true)
      expect(harness.view.state.doc.toString()).toBe('apple')
    } finally {
      harness.cleanup()
    }
  })

  it('cancels a pending request on blur and ignores its late result', async () => {
    const harness = createJsonCompletionHarness({
      doc: 'a',
      cursor: 1,
      editorSetup: false,
      completion: 'server',
      items: [{ label: 'apple' }]
    })
    let resolve!: (value: unknown) => void
    harness.request.mockReturnValueOnce(
      new Promise(value => {
        resolve = value
      })
    )

    try {
      harness.view.focus()
      expect(startCompletion(harness.view)).toBe(true)
      await vi.waitFor(() => expect(harness.request).toHaveBeenCalledTimes(1))
      await vi.waitFor(() => expect(completionStatus(harness.view.state)).toBe('pending'))
      harness.view.contentDOM.blur()
      await vi.waitFor(() => expect(completionStatus(harness.view.state)).toBeNull())
      expect(harness.cancelRequest).toHaveBeenCalledTimes(1)

      resolve({ isIncomplete: true, items: [{ label: 'apple' }] })
      await new Promise(resolveTimer => setTimeout(resolveTimer, 0))
      expect(completionStatus(harness.view.state)).toBeNull()
      expect(currentCompletions(harness.view.state)).toEqual([])
    } finally {
      harness.cleanup()
    }
  })
})

describe('JSON property and string replacement', () => {
  it('accepts a structural suggestion at the imported entity empty property slot', async () => {
    const doc =
      '/** @import(./hostile.base.json) */\n{\n  "minecraft:entity": { "description": { "identifier": "demo:mob" },   }\n}'
    const cursor = doc.indexOf('   }') + 3
    const harness = createJsonCompletionHarness({
      doc,
      cursor,
      items: [
        {
          label: 'components',
          kind: 10,
          insertTextFormat: 2,
          textEdit: {
            range: {
              start: { line: 2, character: 71 },
              end: { line: 2, character: 71 }
            },
            newText: '"components": {${1}}${0}'
          }
        }
      ]
    })

    try {
      expect(startCompletion(harness.view)).toBe(true)
      await vi.waitFor(() =>
        expect(currentCompletions(harness.view.state).map(item => item.displayLabel)).toEqual([
          'components'
        ])
      )

      const event = pressKey(harness.view, 'Enter')
      expect(event.defaultPrevented).toBe(true)
      expect(harness.view.state.doc.toString()).toBe(
        '/** @import(./hostile.base.json) */\n{\n  "minecraft:entity": { "description": { "identifier": "demo:mob" },   "components": {}}\n}'
      )
    } finally {
      harness.cleanup()
    }
  })

  it('filters namespaced components by typed suffix and replaces the entire prefix', async () => {
    const doc =
      '/** @import(./hostile.base.json) */\n{\n  "minecraft:entity": { "description": { "identifier": "demo:mob" }, "components": {   } }\n}'
    const cursor = doc.indexOf('   }') + 3
    const items = ['minecraft:addrider', 'minecraft:attack'].map(label => ({
      label,
      kind: 10,
      insertTextFormat: 2,
      textEdit: {
        range: {
          start: { line: 2, character: 87 },
          end: { line: 2, character: 87 }
        },
        newText: `"${label}": {\${1}}\${0}`
      }
    }))
    const harness = createJsonCompletionHarness({ doc, cursor, items })

    try {
      expect(startCompletion(harness.view)).toBe(true)
      await vi.waitFor(() => expect(currentCompletions(harness.view.state)).toHaveLength(2))
      for (const [index, character] of [...'add'].entries()) {
        const at = harness.view.state.selection.main.head
        harness.view.dispatch({
          changes: { from: at, insert: character },
          selection: { anchor: at + 1 },
          annotations: Transaction.userEvent.of('input.type')
        })
        expect(currentCompletions(harness.view.state).map(item => item.displayLabel)).toEqual(
          index === 0 ? ['minecraft:addrider', 'minecraft:attack'] : ['minecraft:addrider']
        )
      }
      expect(harness.request).toHaveBeenCalledTimes(1)

      pressKey(harness.view, 'Enter')
      expect(harness.view.state.doc.toString()).toBe(
        '/** @import(./hostile.base.json) */\n{\n  "minecraft:entity": { "description": { "identifier": "demo:mob" }, "components": {   "minecraft:addrider": {}} }\n}'
      )
    } finally {
      harness.cleanup()
    }
  })

  it('fuzzy-filters a namespaced component by non-contiguous suffix characters', async () => {
    const harness = createJsonCompletionHarness({
      doc: '{}',
      cursor: 1,
      items: ['minecraft:addrider', 'minecraft:attack'].map(label => ({
        label,
        kind: 10,
        textEdit: {
          range: {
            start: { line: 0, character: 1 },
            end: { line: 0, character: 1 }
          },
          newText: `"${label}": {}`
        }
      }))
    })

    try {
      expect(startCompletion(harness.view)).toBe(true)
      await vi.waitFor(() => expect(currentCompletions(harness.view.state)).toHaveLength(2))
      for (const character of 'adr') {
        const at = harness.view.state.selection.main.head
        harness.view.dispatch({
          changes: { from: at, insert: character },
          selection: { anchor: at + 1 },
          annotations: Transaction.userEvent.of('input.type')
        })
      }
      expect(currentCompletions(harness.view.state).map(item => item.displayLabel)).toEqual([
        'minecraft:addrider'
      ])
      expect(harness.request).toHaveBeenCalledTimes(1)
    } finally {
      harness.cleanup()
    }
  })

  it('keeps a namespaced string list open when typing its namespace after it opens', async () => {
    const harness = createJsonCompletionHarness({
      doc: '{"type": ""}',
      cursor: 10,
      items: [
        {
          label: 'minecraft:pig',
          kind: 12,
          textEdit: {
            range: {
              start: { line: 0, character: 10 },
              end: { line: 0, character: 10 }
            },
            newText: 'minecraft:pig'
          }
        }
      ]
    })

    try {
      expect(startCompletion(harness.view)).toBe(true)
      await vi.waitFor(() => expect(currentCompletions(harness.view.state)).toHaveLength(1))
      for (const character of 'mine') {
        const at = harness.view.state.selection.main.head
        harness.view.dispatch({
          changes: { from: at, insert: character },
          selection: { anchor: at + 1 },
          annotations: Transaction.userEvent.of('input.type')
        })
        expect(currentCompletions(harness.view.state).map(item => item.displayLabel)).toEqual([
          'minecraft:pig'
        ])
      }
      expect(harness.request).toHaveBeenCalledTimes(1)
      pressKey(harness.view, 'Enter')
      expect(harness.view.state.doc.toString()).toBe('{"type": "minecraft:pig"}')
    } finally {
      harness.cleanup()
    }
  })

  it('ignores quotes in JSONC comments when filtering an unquoted value', async () => {
    const prefix = '/* " */ {"type": '
    const harness = createJsonCompletionHarness({
      doc: `${prefix}mineX}`,
      cursor: prefix.length + 4,
      items: [
        {
          label: 'minecraft:pig',
          kind: 12,
          textEdit: {
            range: {
              start: { line: 0, character: prefix.length },
              end: { line: 0, character: prefix.length + 5 }
            },
            newText: '"minecraft:pig"'
          }
        }
      ]
    })

    try {
      expect(startCompletion(harness.view)).toBe(true)
      await vi.waitFor(() =>
        expect(currentCompletions(harness.view.state).map(item => item.label)).toEqual([
          'minecraft:pig'
        ])
      )
      pressKey(harness.view, 'Enter')
      expect(harness.view.state.doc.toString()).toBe(`${prefix}"minecraft:pig"}`)
    } finally {
      harness.cleanup()
    }
  })

  it('filters a value by its full label after a structural colon', async () => {
    const harness = createJsonCompletionHarness({
      doc: '{"type":}',
      cursor: 8,
      items: [
        {
          label: 'minecraft:pig',
          kind: 12,
          textEdit: {
            range: {
              start: { line: 0, character: 8 },
              end: { line: 0, character: 9 }
            },
            newText: '"minecraft:pig"'
          }
        }
      ]
    })

    try {
      harness.view.dispatch({
        changes: { from: 8, insert: 'm' },
        selection: { anchor: 9 },
        annotations: Transaction.userEvent.of('input.type')
      })
      await vi.waitFor(() =>
        expect(currentCompletions(harness.view.state).map(item => item.label)).toEqual([
          'minecraft:pig'
        ])
      )
      pressKey(harness.view, 'Enter')
      expect(harness.view.state.doc.toString()).toBe('{"type":"minecraft:pig"}')
    } finally {
      harness.cleanup()
    }
  })

  it('re-requests a cached string list when an LSP trigger is typed', async () => {
    const harness = createJsonCompletionHarness({
      doc: '{"value":"query"}',
      cursor: 15,
      triggerCharacters: ['.'],
      items: [
        {
          label: 'query.member',
          kind: 12,
          textEdit: {
            range: {
              start: { line: 0, character: 10 },
              end: { line: 0, character: 15 }
            },
            newText: 'query.member'
          }
        }
      ]
    })

    try {
      expect(startCompletion(harness.view)).toBe(true)
      await vi.waitFor(() => expect(currentCompletions(harness.view.state)).toHaveLength(1))
      harness.view.dispatch({
        changes: { from: 15, insert: '.' },
        selection: { anchor: 16 },
        annotations: Transaction.userEvent.of('input.type')
      })
      harness.view.dispatch({
        changes: { from: 16, insert: 'm' },
        selection: { anchor: 17 },
        annotations: Transaction.userEvent.of('input.type')
      })
      await vi.waitFor(() => expect(harness.request).toHaveBeenCalledTimes(2))
      expect(harness.request.mock.calls[1]?.[1].context).toEqual({
        triggerKind: 2,
        triggerCharacter: '.'
      })
    } finally {
      harness.cleanup()
    }
  })

  it('keeps a cached string list open when backspacing onto a trigger', async () => {
    const harness = createJsonCompletionHarness({
      doc: '{"value":"query.m"}',
      cursor: 17,
      triggerCharacters: ['.'],
      items: ['query.member', 'query.method'].map(label => ({
        label,
        textEdit: {
          range: {
            start: { line: 0, character: 10 },
            end: { line: 0, character: 17 }
          },
          newText: label
        }
      }))
    })

    try {
      expect(startCompletion(harness.view)).toBe(true)
      await vi.waitFor(() => expect(currentCompletions(harness.view.state)).toHaveLength(2))
      harness.view.dispatch({
        changes: { from: 16, to: 17 },
        selection: { anchor: 16 },
        annotations: Transaction.userEvent.of('delete.backward')
      })
      expect(currentCompletions(harness.view.state).map(item => item.label)).toEqual([
        'query.member',
        'query.method'
      ])
      expect(harness.request).toHaveBeenCalledTimes(1)
      expect(completionStatus(harness.view.state)).toBe('active')
    } finally {
      harness.cleanup()
    }
  })

  async function typeColonAndExpectRetrigger(
    harness: ReturnType<typeof createJsonCompletionHarness>
  ) {
    harness.view.dispatch({
      changes: { from: 16, insert: ':' },
      selection: { anchor: 17 },
      annotations: Transaction.userEvent.of('input.type')
    })
    await vi.waitFor(() => expect(harness.request).toHaveBeenCalledTimes(2))
    expect(harness.request.mock.calls[1]?.[1].context).toEqual({
      triggerKind: 2,
      triggerCharacter: ':'
    })
  }
  it('re-requests after a deletion and trigger insertion with no net length change', async () => {
    const harness = createJsonCompletionHarness({
      doc: '{"value":"query.m"}',
      cursor: 17,
      triggerCharacters: ['.', ':'],
      items: [
        {
          label: 'query.member',
          textEdit: {
            range: {
              start: { line: 0, character: 10 },
              end: { line: 0, character: 17 }
            },
            newText: 'query.member'
          }
        }
      ]
    })

    try {
      expect(startCompletion(harness.view)).toBe(true)
      await vi.waitFor(() => expect(currentCompletions(harness.view.state)).toHaveLength(1))
      harness.view.dispatch({
        changes: { from: 16, to: 17 },
        selection: { anchor: 16 },
        annotations: Transaction.userEvent.of('delete.backward')
      })
      expect(harness.request).toHaveBeenCalledTimes(1)
      expect(completionStatus(harness.view.state)).toBe('active')

      await typeColonAndExpectRetrigger(harness)
    } finally {
      harness.cleanup()
    }
  })

  it('uses the latest trigger when structural characters are typed rapidly', async () => {
    const harness = createJsonCompletionHarness({
      doc: '{"value":"query"}',
      cursor: 15,
      triggerCharacters: ['.', ':'],
      items: [{ label: 'query.member' }]
    })

    try {
      expect(startCompletion(harness.view)).toBe(true)
      await vi.waitFor(() => expect(currentCompletions(harness.view.state)).toHaveLength(1))
      harness.view.dispatch({
        changes: { from: 15, insert: '.' },
        selection: { anchor: 16 },
        annotations: Transaction.userEvent.of('input.type')
      })
      await typeColonAndExpectRetrigger(harness)
    } finally {
      harness.cleanup()
    }
  })

  it('tracks the main completion trigger while typing with multiple cursors', async () => {
    const harness = createJsonCompletionHarness({
      doc: 'a a',
      cursor: 3,
      triggerCharacters: ['.'],
      items: [{ label: 'a.member' }]
    })

    try {
      expect(startCompletion(harness.view)).toBe(true)
      await vi.waitFor(() => expect(currentCompletions(harness.view.state)).toHaveLength(1))
      harness.view.dispatch({
        changes: [
          { from: 1, insert: '.' },
          { from: 3, insert: '.' }
        ],
        selection: EditorSelection.create(
          [EditorSelection.cursor(2), EditorSelection.cursor(5)],
          1
        ),
        annotations: Transaction.userEvent.of('input.type')
      })
      await vi.waitFor(() => expect(harness.request).toHaveBeenCalledTimes(2))
      expect(harness.request.mock.calls[1]?.[1].context).toEqual({
        triggerKind: 2,
        triggerCharacter: '.'
      })
    } finally {
      harness.cleanup()
    }
  })

  it('does not reopen completion after replacing a property that already has a value', async () => {
    const harness = createJsonCompletionHarness({
      doc: '{"old": 1}',
      cursor: 4,
      items: [
        {
          label: 'new',
          filterText: 'old',
          kind: 10,
          textEdit: {
            range: {
              start: { line: 0, character: 1 },
              end: { line: 0, character: 6 }
            },
            newText: '"new"'
          }
        }
      ]
    })

    try {
      expect(startCompletion(harness.view)).toBe(true)
      await vi.waitFor(() => expect(currentCompletions(harness.view.state)).toHaveLength(1))
      pressKey(harness.view, 'Enter')
      expect(harness.view.state.doc.toString()).toBe('{"new": 1}')
      await new Promise(resolve => setTimeout(resolve, 75))
      expect(harness.request).toHaveBeenCalledTimes(1)
      expect(completionStatus(harness.view.state)).toBeNull()
    } finally {
      harness.cleanup()
    }
  })

  it.each([
    {
      name: 'an empty quoted property',
      doc: '{"": 1}',
      cursor: 2,
      from: 1,
      to: 3,
      label: 'format_version',
      newText: '"format_version"',
      expected: '{"format_version": 1}'
    },
    {
      name: 'a quoted property with a suffix',
      doc: '{"forX": 1}',
      cursor: 5,
      from: 1,
      to: 7,
      label: 'format_version',
      newText: '"format_version"',
      expected: '{"format_version": 1}'
    },
    {
      name: 'an unterminated quoted property',
      doc: '{"for',
      cursor: 5,
      from: 1,
      to: 5,
      label: 'format_version',
      newText: '"format_version"',
      expected: '{"format_version"'
    },
    {
      name: 'an unquoted property with a suffix',
      doc: '{forX: 1}',
      cursor: 4,
      from: 1,
      to: 5,
      label: 'format_version',
      newText: '"format_version"',
      expected: '{"format_version": 1}'
    },
    {
      name: 'an empty quoted string',
      doc: '{"type": ""}',
      cursor: 10,
      from: 10,
      to: 10,
      label: 'minecraft:pig',
      newText: 'minecraft:pig',
      expected: '{"type": "minecraft:pig"}'
    },
    {
      name: 'a quoted string with a suffix',
      doc: '{"type": "mineX"}',
      cursor: 14,
      from: 10,
      to: 15,
      label: 'minecraft:pig',
      newText: 'minecraft:pig',
      expected: '{"type": "minecraft:pig"}'
    },
    {
      name: 'an unterminated quoted string',
      doc: '{"type": "mine',
      cursor: 14,
      from: 10,
      to: 14,
      label: 'minecraft:pig',
      newText: 'minecraft:pig',
      expected: '{"type": "minecraft:pig'
    },
    {
      name: 'an unquoted string with a suffix',
      doc: '{"type": mineX}',
      cursor: 13,
      from: 9,
      to: 14,
      label: 'minecraft:pig',
      newText: '"minecraft:pig"',
      expected: '{"type": "minecraft:pig"}'
    },
    {
      name: 'an unquoted namespaced string with a suffix',
      doc: '{"type": minecraft:pX}',
      cursor: 20,
      from: 9,
      to: 21,
      label: 'minecraft:pig',
      newText: '"minecraft:pig"',
      expected: '{"type": "minecraft:pig"}'
    }
  ])('replaces $name', async ({ doc, cursor, from, to, label, newText, expected }) => {
    const harness = createJsonCompletionHarness({
      doc,
      cursor,
      items: [replacementItem(label, from, to, newText)]
    })

    try {
      expect(startCompletion(harness.view)).toBe(true)
      await vi.waitFor(() => expect(currentCompletions(harness.view.state)).toHaveLength(1))
      expect(currentCompletions(harness.view.state)[0]?.displayLabel).toBe(label)
      pressKey(harness.view, 'Enter')
      expect(harness.view.state.doc.toString()).toBe(expected)
    } finally {
      harness.cleanup()
    }
  })

  it.each([
    {
      name: 'quoted property',
      doc: '{"": 1}',
      cursor: 2,
      insert: 'f',
      from: 1,
      to: 4,
      label: 'format_version',
      newText: '"format_version"',
      expected: '{"format_version": 1}'
    },
    {
      name: 'unquoted property',
      doc: '{: 1}',
      cursor: 1,
      insert: 'f',
      from: 1,
      to: 2,
      label: 'format_version',
      newText: '"format_version"',
      expected: '{"format_version": 1}'
    },
    {
      name: 'quoted string',
      doc: '{"type": ""}',
      cursor: 10,
      insert: 'm',
      from: 10,
      to: 11,
      label: 'minecraft:pig',
      newText: 'minecraft:pig',
      expected: '{"type": "minecraft:pig"}'
    },
    {
      name: 'unquoted string',
      doc: '{"type": }',
      cursor: 9,
      insert: 'm',
      from: 9,
      to: 10,
      label: 'minecraft:pig',
      newText: '"minecraft:pig"',
      expected: '{"type": "minecraft:pig"}'
    }
  ])(
    'opens and accepts while typing a $name',
    async ({ doc, cursor, insert, from, to, label, newText, expected }) => {
      const harness = createJsonCompletionHarness({
        doc,
        cursor,
        items: [replacementItem(label, from, to, newText)]
      })

      try {
        harness.view.dispatch({
          changes: { from: cursor, insert },
          selection: { anchor: cursor + insert.length },
          annotations: Transaction.userEvent.of('input.type')
        })
        await vi.waitFor(() =>
          expect(currentCompletions(harness.view.state).map(item => item.label)).toEqual([label])
        )
        pressKey(harness.view, 'Enter')
        expect(harness.view.state.doc.toString()).toBe(expected)
        expect(harness.request.mock.calls[0]?.[1].context).toEqual({ triggerKind: 1 })
      } finally {
        harness.cleanup()
      }
    }
  )

  it('refreshes an unquoted list when a namespace colon is typed', async () => {
    const harness = createJsonCompletionHarness({
      doc: '{"type": min}',
      cursor: 12,
      triggerCharacters: [':'],
      items: [
        {
          label: 'minecraft:pig',
          kind: 12,
          textEdit: {
            range: {
              start: { line: 0, character: 9 },
              end: { line: 0, character: 14 }
            },
            newText: '"minecraft:pig"'
          }
        }
      ]
    })

    try {
      harness.view.dispatch({
        changes: { from: 12, insert: 'e' },
        selection: { anchor: 13 },
        annotations: Transaction.userEvent.of('input.type')
      })
      await vi.waitFor(() => expect(currentCompletions(harness.view.state)).toHaveLength(1))
      harness.view.dispatch({
        changes: { from: 13, insert: ':' },
        selection: { anchor: 14 },
        annotations: Transaction.userEvent.of('input.type')
      })
      await vi.waitFor(() => expect(harness.request).toHaveBeenCalledTimes(2))
      expect(harness.request.mock.calls[1]?.[1].context).toEqual({
        triggerKind: 2,
        triggerCharacter: ':'
      })
      await vi.waitFor(() =>
        expect(currentCompletions(harness.view.state).map(item => item.displayLabel)).toEqual([
          'minecraft:pig'
        ])
      )
      pressKey(harness.view, 'Enter')
      expect(harness.view.state.doc.toString()).toBe('{"type": "minecraft:pig"}')
    } finally {
      harness.cleanup()
    }
  })

  it("maps and applies each item's own replacement range for mixed JSON values", async () => {
    const items: TestCompletionItem[] = [
      {
        label: 'tree',
        kind: 12,
        textEdit: {
          range: {
            start: { line: 0, character: 11 },
            end: { line: 0, character: 14 }
          },
          newText: 'tree'
        }
      },
      {
        label: 'true',
        kind: 12,
        textEdit: {
          range: {
            start: { line: 0, character: 10 },
            end: { line: 0, character: 15 }
          },
          newText: 'true'
        }
      }
    ]
    const stringHarness = createJsonCompletionHarness({
      doc: '{"value": "trX"}',
      cursor: 13,
      items
    })

    try {
      expect(startCompletion(stringHarness.view)).toBe(true)
      await vi.waitFor(() => expect(currentCompletions(stringHarness.view.state)).toHaveLength(2))
      stringHarness.view.dispatch({
        changes: { from: 13, insert: 'ee' },
        selection: { anchor: 15 },
        annotations: Transaction.userEvent.of('input.type')
      })
      expect(currentCompletions(stringHarness.view.state).map(item => item.label)).toEqual(['tree'])
      pressKey(stringHarness.view, 'Enter')
      expect(stringHarness.view.state.doc.toString()).toBe('{"value": "tree"}')
      expect(stringHarness.request).toHaveBeenCalledTimes(1)
    } finally {
      stringHarness.cleanup()
    }

    const booleanHarness = createJsonCompletionHarness({
      doc: '{"value": "trX"}',
      cursor: 13,
      items
    })
    try {
      expect(startCompletion(booleanHarness.view)).toBe(true)
      await vi.waitFor(() => expect(currentCompletions(booleanHarness.view.state)).toHaveLength(2))
      booleanHarness.view.dispatch({
        changes: { from: 13, insert: 'u' },
        selection: { anchor: 14 },
        annotations: Transaction.userEvent.of('input.type')
      })
      expect(currentCompletions(booleanHarness.view.state).map(item => item.label)).toEqual([
        'true'
      ])
      pressKey(booleanHarness.view, 'Enter')
      expect(booleanHarness.view.state.doc.toString()).toBe('{"value": true}')
      expect(booleanHarness.request).toHaveBeenCalledTimes(1)
    } finally {
      booleanHarness.cleanup()
    }
  })
})

/** Type through the editor's input handlers, as the browser would (closeBrackets, overtype). */
function typeText(view: EditorView, text: string): void {
  for (const character of text) {
    const { from, to } = view.state.selection.main
    const insert = () =>
      view.state.update({
        changes: { from, to, insert: character },
        selection: { anchor: from + character.length },
        userEvent: 'input.type'
      })
    const handled = view.state
      .facet(EditorView.inputHandler)
      .some(handler => handler(view, from, to, character, insert))
    if (!handled) view.dispatch(insert())
  }
}

function replacementItem(
  label: string,
  from: number,
  to: number,
  newText: string
): TestCompletionItem {
  return {
    label,
    kind: label === 'format_version' ? 10 : 12,
    textEdit: {
      range: {
        start: { line: 0, character: from },
        end: { line: 0, character: to }
      },
      newText
    }
  }
}
function snippetItem(label: string, at: number, newText: string): TestCompletionItem {
  return {
    label,
    kind: 10,
    insertTextFormat: 2,
    textEdit: {
      range: { start: { line: 0, character: at }, end: { line: 0, character: at } },
      newText
    }
  }
}

describe('JSON snippet editing', () => {
  it('continues the outer snippet with Tab after a nested snippet finishes', async () => {
    const harness = createJsonCompletionHarness({ doc: '{', cursor: 1, items: [] })
    harness.request
      .mockResolvedValueOnce([snippetItem('outer', 1, '"outer": {${1}},${0}')])
      .mockResolvedValueOnce([snippetItem('inner', 11, '"inner": "${1}"${0}')])

    try {
      startCompletion(harness.view)
      await vi.waitFor(() => expect(currentCompletions(harness.view.state)).toHaveLength(1))
      pressKey(harness.view, 'Enter')
      expect(harness.view.state.doc.toString()).toBe('{"outer": {},')

      startCompletion(harness.view)
      await vi.waitFor(() => expect(currentCompletions(harness.view.state)[0]?.label).toBe('inner'))
      pressKey(harness.view, 'Enter')
      typeText(harness.view, 'x')
      expect(harness.view.state.doc.toString()).toBe('{"outer": {"inner": "x"},')

      pressKey(harness.view, 'Tab')
      expect(harness.view.state.selection.main.head).toBe('{"outer": {"inner": "x"'.length)
      pressKey(harness.view, 'Tab')
      expect(harness.view.state.selection.main.head).toBe(harness.view.state.doc.length)
      expect(harness.view.state.doc.toString()).toBe('{"outer": {"inner": "x"},')
    } finally {
      harness.cleanup()
    }
  })

  it('types over the closing quote a snippet inserted', async () => {
    const harness = createJsonCompletionHarness({
      doc: '{',
      cursor: 1,
      items: [snippetItem('k', 1, '"k": "${1}"${0}')]
    })

    try {
      startCompletion(harness.view)
      await vi.waitFor(() => expect(currentCompletions(harness.view.state)).toHaveLength(1))
      pressKey(harness.view, 'Enter')
      typeText(harness.view, 'abc"')
      expect(harness.view.state.doc.toString()).toBe('{"k": "abc"')
      expect(harness.view.state.selection.main.head).toBe(harness.view.state.doc.length)
      // Only the snippet's own closing quote is skipped.
      typeText(harness.view, '"')
      expect(harness.view.state.doc.toString()).toBe('{"k": "abc""')
    } finally {
      harness.cleanup()
    }
  })

  it('marks placeholders with text and leaves empty stops unmarked', async () => {
    const harness = createJsonCompletionHarness({
      doc: '{',
      cursor: 1,
      items: [snippetItem('k', 1, '"k": ${1:false},${0}')]
    })

    try {
      startCompletion(harness.view)
      await vi.waitFor(() => expect(currentCompletions(harness.view.state)).toHaveLength(1))
      pressKey(harness.view, 'Enter')
      const marks = harness.view.contentDOM.querySelectorAll('.cm-snippetField')
      expect([...marks].map(mark => mark.textContent)).toEqual(['false'])
      expect(harness.view.contentDOM.querySelector('.cm-snippetFieldPosition')).toBeNull()
    } finally {
      harness.cleanup()
    }
  })
})

describe('JSON value containers', () => {
  it.each([
    ['{}', '{${1}}', '{', '}'],
    ['[]', '[${1}]', '[', ']']
  ])(
    'places the cursor inside an accepted %s value and splits it on Enter',
    async (label, newText, open, close) => {
      const doc = '{"a": }'
      const harness = createJsonCompletionHarness({
        doc,
        cursor: 6,
        items: [{ ...snippetItem(label, 6, newText), kind: 22 }]
      })

      try {
        startCompletion(harness.view)
        await vi.waitFor(() => expect(currentCompletions(harness.view.state)).toHaveLength(1))
        pressKey(harness.view, 'Enter')
        expect(harness.view.state.doc.toString()).toBe(`{"a": ${open}${close}}`)
        expect(harness.view.state.selection.main.head).toBe(7)

        pressKey(harness.view, 'Enter')
        expect(harness.view.state.doc.toString()).toBe(`{"a": ${open}\n\t\n${close}}`)
        expect(harness.view.state.selection.main.head).toBe(9)
      } finally {
        harness.cleanup()
      }
    }
  )
})

describe('mcfunction score map completion', () => {
  it('opens suggestions while typing command and argument slots without a manual trigger', async () => {
    for (const [prefix, typed, label] of [
      ['', 'e', 'execute'],
      ['execute', ' ', 'as'],
      ['execute as ', '@', '@s'],
      ['execute as @s', '[', 'type'],
      ['execute as @s[type', '=', 'minecraft:player'],
      ['execute as @s[type=', '!', 'minecraft:player'],
      ['execute positioned ', '~', '~'],
      ['tp ', '^', '^'],
      ['effect @s wither ', '1', '1'],
      ['function demo', '/', 'demo/start'],
      ['execute positioned ', '-', '0']
    ] as const) {
      const request = vi.fn().mockResolvedValue([{ label }])
      const { view, cleanup } = createCompletionView({
        uri: 'file:///pack/functions/main.mcfunction',
        languageID: 'mcfunction',
        request,
        state: {
          doc: prefix,
          selection: { anchor: prefix.length },
          extensions: [createSalpLspCompletion(() => false)]
        }
      })
      try {
        typeText(view, typed)
        await vi.waitFor(() =>
          expect(
            currentCompletions(view.state).map(item => item.label),
            `${prefix}${typed}`
          ).toEqual([label])
        )
        expect(request.mock.calls[0]?.[1].position).toEqual({
          line: 0,
          character: prefix.length + typed.length
        })
      } finally {
        cleanup()
      }
    }
  })

  it('replaces the braces menu with objectives and accepts one inside the map', async () => {
    const doc = 'scoreboard objectives add test dummy\neffect @s[scores=] wither 30 1'
    const cursor = doc.indexOf(']')
    const character = cursor - doc.indexOf('\n') - 1
    const range = (from: number) => ({
      start: { line: 1, character: from },
      end: { line: 1, character: from }
    })
    // Protocol responses for the two distinct slots: the map value, then a key.
    const request = vi
      .fn()
      .mockResolvedValueOnce([
        {
          label: '{}',
          kind: 22,
          insertTextFormat: 2,
          textEdit: { range: range(character), newText: '{${1}}' },
          command: { title: 'Suggest', command: 'editor.action.triggerSuggest' }
        }
      ])
      .mockResolvedValueOnce([
        {
          label: 'test',
          kind: 10,
          textEdit: { range: range(character + 1), newText: 'test=' }
        }
      ])
      .mockResolvedValue([])
    const { view, cleanup } = createCompletionView({
      uri: 'file:///pack/functions/main.mcfunction',
      languageID: 'mcfunction',
      request,
      triggerCharacters: ['{', '='],
      toPosition: (position: number) => ({ line: 1, character: position - doc.indexOf('\n') - 1 }),
      state: {
        doc,
        selection: { anchor: cursor },
        extensions: [createSalpLspCompletion(() => false)]
      }
    })
    try {
      startCompletion(view)
      await vi.waitFor(() =>
        expect(currentCompletions(view.state).map(item => item.label)).toEqual(['{}'])
      )
      pressKey(view, 'Enter')
      expect(view.state.doc.toString()).toBe(doc.replace('scores=', 'scores={}'))
      expect(view.state.selection.main.empty).toBe(true)
      expect(view.state.selection.main.head).toBe(cursor + 1)
      await vi.waitFor(() =>
        expect(currentCompletions(view.state).map(item => item.label)).toEqual(['test'])
      )
      expect(request.mock.calls[1]?.[1].position).toEqual({ line: 1, character: character + 1 })
      expect(request.mock.calls[1]?.[1].context).toEqual({ triggerKind: 1 })
      pressKey(view, 'Enter')
      expect(view.state.doc.toString()).toBe(doc.replace('scores=', 'scores={test=}'))
    } finally {
      cleanup()
    }
  })
})
