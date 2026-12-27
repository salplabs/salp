import { indentUnit } from '@codemirror/language'
import { EditorSelection, EditorState } from '@codemirror/state'
import { LSPPlugin, type LSPClient } from '@salpland/codemirror-lsp'
import type { EditorView } from '@codemirror/view'
import { describe, expect, it, vi } from 'vitest'
import {
  applyLspTextEdits,
  formattingChanges,
  mapSelectionThroughFormatting,
  formattingOptions,
  formattingRequest,
  formatDocument,
  runDocumentFormat,
  formatDocumentSource,
  isFormattableDocumentPath,
  isMcfunctionDocumentPath,
  lspRangeForSelection,
  salpFormattingEnabled,
  salpFormatKeymap
} from './lspFormatting'

describe('JSON LSP formatting', () => {
  it('always requests tab-based formatting while retaining the configured tab width', () => {
    const spaces = EditorState.create({
      doc: '{}',
      extensions: [indentUnit.of('  '), EditorState.tabSize.of(4)]
    })
    expect(formattingOptions(spaces)).toEqual({ tabSize: 4, insertSpaces: false })

    const tabs = EditorState.create({
      doc: '{}',
      extensions: [indentUnit.of('\t'), EditorState.tabSize.of(2)]
    })
    expect(formattingOptions(tabs)).toEqual({ tabSize: 2, insertSpaces: false })

    const range = { start: { line: 1, character: 2 }, end: { line: 2, character: 3 } }
    expect(
      formattingRequest('file:///pack/data.json', { tabSize: 2, insertSpaces: true }, range)
    ).toEqual({
      method: 'textDocument/rangeFormatting',
      params: {
        textDocument: { uri: 'file:///pack/data.json' },
        options: { tabSize: 2, insertSpaces: false },
        range
      }
    })
    expect(
      formattingRequest('file:///pack/data.json', { tabSize: 2, insertSpaces: true }).method
    ).toBe('textDocument/formatting')
  })

  it('maps CodeMirror selections to LSP ranges and uses the selection-aware keymap', () => {
    const range = lspRangeForSelection({ empty: false, from: 3, to: 8 }, offset => ({
      line: Math.floor(offset / 10),
      character: offset % 10
    }))
    expect(range).toEqual({
      start: { line: 0, character: 3 },
      end: { line: 0, character: 8 }
    })
    expect(
      lspRangeForSelection({ empty: true, from: 3, to: 3 }, () => ({ line: 0, character: 0 }))
    ).toBeUndefined()
    expect(salpFormatKeymap).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ key: 'Shift-Alt-f', preventDefault: true })
      ])
    )
    expect(salpFormatKeymap).toHaveLength(1)
  })

  it('consumes the shortcut while the LSP plugin is unavailable', () => {
    const view = {
      plugin: () => null,
      state: EditorState.create({
        doc: '{}',
        extensions: [salpFormattingEnabled.of(true)]
      })
    } as unknown as EditorView
    expect(runDocumentFormat(view)).toBe(true)
  })

  it('does not reserve the shortcut for non-JSON editors', () => {
    const view = {
      plugin: () => null,
      state: EditorState.create({ doc: 'text' })
    } as unknown as EditorView
    expect(runDocumentFormat(view)).toBe(false)
  })

  it('uses one formatter action for both empty and non-empty selections', async () => {
    const request = vi.fn().mockResolvedValue([
      {
        range: { start: { line: 0, character: 0 }, end: { line: 0, character: 2 } },
        newText: '{}'
      }
    ])
    const client = {
      serverCapabilities: {
        documentFormattingProvider: true,
        documentRangeFormattingProvider: true
      },
      sync: vi.fn(),
      request,
      withMapping: (run: (mapping: unknown) => Promise<boolean>) =>
        run({
          mapPosition: (_uri: string, position: { line: number; character: number }) =>
            position.character,
          getMapping: () => null
        })
    }
    const plugin = {
      uri: 'file:///pack/data.json',
      client,
      toPosition(offset: number) {
        if (this !== plugin) throw new Error('toPosition receiver was lost')
        return { line: 0, character: offset }
      }
    } as unknown as LSPPlugin
    const getPlugin = vi.spyOn(LSPPlugin, 'get').mockReturnValue(plugin)

    try {
      const fullView = {
        state: EditorState.create({ doc: '{}' }),
        dispatch: vi.fn()
      } as unknown as EditorView
      await expect(formatDocument(fullView)).resolves.toBe(true)
      expect(request).toHaveBeenLastCalledWith('textDocument/formatting', expect.anything())

      const rangeView = {
        state: EditorState.create({
          doc: '{}',
          selection: EditorSelection.range(0, 1)
        }),
        dispatch: vi.fn()
      } as unknown as EditorView
      await expect(formatDocument(rangeView)).resolves.toBe(true)
      expect(request).toHaveBeenLastCalledWith(
        'textDocument/rangeFormatting',
        expect.objectContaining({
          range: {
            start: { line: 0, character: 0 },
            end: { line: 0, character: 1 }
          }
        })
      )

      await expect(formatDocument(rangeView, 'document')).resolves.toBe(true)
      expect(request).toHaveBeenLastCalledWith('textDocument/formatting', expect.anything())
    } finally {
      getPlugin.mockRestore()
    }
  })

  it('applies UTF-16 LSP edits in reverse document order', () => {
    const source = '{\n  "a": 1,\n  "b": 2\n}'
    expect(
      applyLspTextEdits(source, [
        {
          range: { start: { line: 1, character: 7 }, end: { line: 1, character: 8 } },
          newText: '10'
        },
        {
          range: { start: { line: 2, character: 7 }, end: { line: 2, character: 8 } },
          newText: '20'
        }
      ])
    ).toBe('{\n  "a": 10,\n  "b": 20\n}')
  })

  it('turns a full formatter replacement into anchored whitespace changes', () => {
    const source = '{"item":{"name":"boat","count":1}}'
    const formatted = '{\n  "item": {\n    "name": "boat",\n    "count": 1\n  }\n}'
    const changes = formattingChanges(source, formatted)
    expect(changes.length).toBeGreaterThan(1)
    expect(changes.every(change => change.insert.trim() === '' || change.from === change.to)).toBe(
      true
    )

    const cursor = source.indexOf('boat') + 2
    expect(changes.some(change => cursor >= change.from && cursor < change.to)).toBe(false)
    const state = EditorState.create({ doc: source, selection: EditorSelection.cursor(cursor) })
    const mapped = mapSelectionThroughFormatting(state.selection, state, changes)
    expect(mapped.main.head).toBe(formatted.indexOf('boat') + 2)
  })

  it.each([
    ['leading and trailing whitespace', '  a b\n\n', 'a  b\n', 3],
    ['Unicode whitespace', 'a\u00a0\u2003b\ufeff', 'a b', 2],
    ['whitespace only', ' \n', '\t', 1],
    ['identical text', 'a\u200bb c', 'a\u200bb c', 0],
    ['changed characters', 'a b', 'a c', 1],
    ['added characters', 'a ', 'a b', 1]
  ])('turns %s into minimal changes', (_name, source, formatted, count) => {
    const changes = formattingChanges(source, formatted)
    expect(changes).toHaveLength(count)
    const state = EditorState.create({ doc: source })
    expect(state.update({ changes }).state.doc.toString()).toBe(formatted)
  })

  it('applies insertions at one position in the order they are listed', () => {
    const at = { start: { line: 1, character: 0 }, end: { line: 1, character: 0 } }
    expect(
      applyLspTextEdits('a\nb', [
        { range: at, newText: '1' },
        { range: at, newText: '2' }
      ])
    ).toBe('a\n12b')
  })

  it('rejects positions past a line or the document', () => {
    for (const [line, character] of [
      [0, 2],
      [2, 0],
      [-1, 0],
      [0, 0.5]
    ]) {
      const position = { line: line!, character: character! }
      expect(
        applyLspTextEdits('a\nb', [{ range: { start: position, end: position }, newText: 'x' }])
      ).toBeNull()
    }
  })

  it('requests full formatting with the configured options for JSONC too', async () => {
    const request = vi.fn().mockResolvedValue([
      {
        range: { start: { line: 0, character: 0 }, end: { line: 0, character: 2 } },
        newText: '{\n}'
      }
    ])
    const client = {
      serverCapabilities: { documentFormattingProvider: true },
      sync: vi.fn(),
      request
    } as unknown as LSPClient

    await expect(
      formatDocumentSource({
        client,
        uri: 'file:///pack/data.jsonc',
        source: '{}',
        tabSize: 4
      })
    ).resolves.toBe('{\n}')
    expect(request).toHaveBeenCalledWith('textDocument/formatting', {
      textDocument: { uri: 'file:///pack/data.jsonc' },
      options: { tabSize: 4, insertSpaces: false }
    })
    expect(client.sync).toHaveBeenCalledOnce()
  })

  it('rejects invalid and overlapping standalone edits', () => {
    expect(
      applyLspTextEdits('{}', [
        {
          range: { start: { line: -1, character: 0 }, end: { line: 0, character: 1 } },
          newText: 'x'
        }
      ])
    ).toBeNull()
    expect(
      applyLspTextEdits('{}', [
        {
          range: { start: { line: 0, character: 0 }, end: { line: 0, character: 2 } },
          newText: 'x'
        },
        {
          range: { start: { line: 0, character: 1 }, end: { line: 0, character: 2 } },
          newText: 'y'
        }
      ])
    ).toBeNull()
  })

  it('accepts mcfunction file URIs for formatting and rejects text files', () => {
    expect(isMcfunctionDocumentPath('file:///pack/functions/main.mcfunction')).toBe(true)
    expect(isFormattableDocumentPath('file:///pack/functions/main.mcfunction')).toBe(true)
    expect(isFormattableDocumentPath('file:///pack/functions/main.txt')).toBe(false)
  })

  it('requests formatting for an inactive mcfunction document', async () => {
    const request = vi.fn().mockResolvedValue([
      {
        range: { start: { line: 0, character: 0 }, end: { line: 0, character: 19 } },
        newText: 'function demo/start\n'
      }
    ])
    const client = {
      serverCapabilities: { documentFormattingProvider: true },
      sync: vi.fn(),
      request
    } as unknown as LSPClient

    await expect(
      formatDocumentSource({
        client,
        uri: 'file:///pack/functions/main.mcfunction',
        source: 'function demo/start',
        tabSize: 4
      })
    ).resolves.toBe('function demo/start\n')
  })
})
