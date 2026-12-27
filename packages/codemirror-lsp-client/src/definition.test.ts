// @vitest-environment jsdom

import { EditorState } from '@codemirror/state'
import { EditorView } from '@codemirror/view'
import { afterEach, describe, expect, it, vi } from 'vite-plus/test'
import {
  jumpToDefinition,
  jumpToDefinitionAt,
  jumpToDefinitionClick,
  jumpToDefinitionKeymap
} from './definition'
import { LSPPlugin } from './plugin'

// CodeMirror still measures text when the definition handler lets a click through.
Range.prototype.getClientRects ??= () =>
  Object.assign([], { item: () => null }) as unknown as DOMRectList
Range.prototype.getBoundingClientRect ??= () => new DOMRect()

const views: EditorView[] = []
afterEach(() => {
  views.splice(0).forEach(view => view.destroy())
  vi.restoreAllMocks()
})

function fixture(
  options: {
    capability?: boolean | undefined
    selection?: number
  } = {}
) {
  const request = vi.fn().mockResolvedValue(null)
  const plugin = {
    uri: 'file:///pack/a.json',
    client: {
      hasCapability: vi.fn().mockReturnValue(options.capability),
      sync: vi.fn(),
      withMapping: (run: (mapping: unknown) => Promise<unknown>) => run({}),
      request
    },
    toPosition: (offset: number) => ({ line: 0, character: offset }),
    reportError: vi.fn()
  }
  vi.spyOn(LSPPlugin, 'get').mockReturnValue(plugin as never)
  const view = new EditorView({
    state: EditorState.create({
      doc: 'hello world',
      selection: { anchor: options.selection ?? 0 },
      extensions: [jumpToDefinitionClick]
    })
  })
  views.push(view)
  return { view, plugin, request }
}

describe('jumpToDefinitionAt', () => {
  it('requests the definition at the given offset, not the selection', () => {
    const { view, request, plugin } = fixture({ selection: 0 })
    expect(jumpToDefinitionAt(view, 6)).toBe(true)
    expect(plugin.client.sync).toHaveBeenCalledOnce()
    expect(request).toHaveBeenCalledWith('textDocument/definition', {
      textDocument: { uri: plugin.uri },
      position: { line: 0, character: 6 }
    })
  })

  it('uses the selection head for the F12 command', () => {
    const { view, request, plugin } = fixture({ selection: 4 })
    expect(jumpToDefinition(view)).toBe(true)
    expect(request).toHaveBeenCalledWith('textDocument/definition', {
      textDocument: { uri: plugin.uri },
      position: { line: 0, character: 4 }
    })
  })

  it('returns false when the server has no definition provider', () => {
    const { view, request } = fixture({ capability: false })
    expect(jumpToDefinitionAt(view, 2)).toBe(false)
    expect(request).not.toHaveBeenCalled()
  })
})

describe('jumpToDefinitionClick', () => {
  it('binds F12', () => {
    expect(jumpToDefinitionKeymap).toEqual([
      expect.objectContaining({ key: 'F12', preventDefault: true })
    ])
  })

  it('ignores plain clicks and Alt-modified clicks', () => {
    const { view, request } = fixture()
    vi.spyOn(view, 'posAtCoords').mockReturnValue(6)
    const plain = new MouseEvent('mousedown', { button: 0, bubbles: true })
    const withAlt = new MouseEvent('mousedown', {
      button: 0,
      metaKey: true,
      altKey: true,
      bubbles: true
    })
    expect(view.contentDOM.dispatchEvent(plain)).toBe(true)
    expect(view.contentDOM.dispatchEvent(withAlt)).toBe(true)
    expect(request).not.toHaveBeenCalled()
  })

  it('Ctrl/Cmd-click jumps to the definition under the pointer', () => {
    const { view, request, plugin } = fixture()
    vi.spyOn(view, 'posAtCoords').mockReturnValue(6)
    const event = new MouseEvent('mousedown', {
      button: 0,
      metaKey: true,
      clientX: 10,
      clientY: 10,
      bubbles: true,
      cancelable: true
    })
    expect(view.contentDOM.dispatchEvent(event)).toBe(false)
    expect(event.defaultPrevented).toBe(true)
    expect(request).toHaveBeenCalledWith('textDocument/definition', {
      textDocument: { uri: plugin.uri },
      position: { line: 0, character: 6 }
    })
  })
})
