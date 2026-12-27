// @vitest-environment jsdom

import { EditorState } from '@codemirror/state'
import { EditorView } from '@codemirror/view'
import { LSPClient } from '@salpland/codemirror-lsp'
import type { ServerCapabilities } from 'vscode-languageserver-protocol'
import { describe, expect, it, vi } from 'vitest'
import { FeatureTransport as FakeTransport, useLspTimers } from '../../../test/lspTransport'
import { formatDocument } from './lspFormatting'
import { salpServerDecorations } from './lspDecorations'

const cleanup = useLspTimers()

const doc = '{"name": "item.demo:sword.name", "color": "#ff0000"}'

async function editor(capabilities: ServerCapabilities) {
  const transport = new FakeTransport()
  const client = new LSPClient()
  client.connect(transport)
  cleanup.push(() => client.disconnect())
  transport.reply(transport.messages[0]!, {
    capabilities: { textDocumentSync: 2, ...capabilities }
  })
  await client.initializing
  const view = new EditorView({
    state: EditorState.create({
      doc,
      extensions: [client.plugin('file:///pack/a.json', 'json'), salpServerDecorations()]
    }),
    parent: document.body
  })
  cleanup.push(() => view.destroy())
  return { transport, view }
}

const colorStart = doc.indexOf('"#ff0000"')
const red = { red: 1, green: 0, blue: 0, alpha: 1 }

async function answer(transport: FakeTransport) {
  await vi.advanceTimersByTimeAsync(0)
  const hint = transport.requests('textDocument/inlayHint').at(-1)!
  const colors = transport.requests('textDocument/documentColor').at(-1)!
  transport.reply(hint, [
    {
      position: { line: 0, character: doc.indexOf(',') },
      label: '= Sword',
      tooltip: 'Sword (en_US)',
      paddingLeft: true
    }
  ])
  transport.reply(colors, [
    {
      range: {
        start: { line: 0, character: colorStart },
        end: { line: 0, character: colorStart + 9 }
      },
      color: red
    }
  ])
  await vi.advanceTimersByTimeAsync(0)
}

describe('server decorations', () => {
  it('requests nothing when the server offers neither feature', async () => {
    const { transport } = await editor({})
    await vi.advanceTimersByTimeAsync(1000)
    expect(transport.requests('textDocument/inlayHint')).toHaveLength(0)
    expect(transport.requests('textDocument/documentColor')).toHaveLength(0)
  })

  it('renders inlay hints and color swatches and refreshes after edits', async () => {
    const { transport, view } = await editor({ inlayHintProvider: true, colorProvider: true })
    await answer(transport)
    const hint = view.dom.querySelector('.cm-salp-inlay-hint')!
    expect(hint.textContent).toBe('= Sword')
    expect((hint as HTMLElement).title).toBe('Sword (en_US)')
    const swatch = view.dom.querySelector<HTMLElement>('.cm-salp-color-swatch')!
    expect(swatch.style.backgroundColor).toBe('rgb(255, 0, 0)')

    view.dispatch({ changes: { from: 0, insert: ' ' } })
    await vi.advanceTimersByTimeAsync(399)
    expect(transport.requests('textDocument/inlayHint')).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(transport.requests('textDocument/inlayHint')).toHaveLength(2)
  })

  it('formats the original range after text is inserted before it', async () => {
    const { transport, view } = await editor({ documentFormattingProvider: true })
    const pending = formatDocument(view)
    await vi.advanceTimersByTimeAsync(0)
    const request = transport.requests('textDocument/formatting')[0]!
    const space = doc.indexOf(' ')
    view.dispatch({ changes: { from: 0, insert: '  ' } })
    transport.reply(request, [
      {
        range: {
          start: { line: 0, character: space },
          end: { line: 0, character: space + 1 }
        },
        newText: ''
      }
    ])
    expect(await pending).toBe(true)
    expect(view.state.doc.toString()).toBe('  ' + doc.replace(': ', ':'))
  })

  it('keeps insertions at both edges of a formatter replacement', async () => {
    const { transport, view } = await editor({ documentFormattingProvider: true })
    const pending = formatDocument(view)
    await vi.advanceTimersByTimeAsync(0)
    const request = transport.requests('textDocument/formatting')[0]!
    const space = doc.indexOf(' ')
    view.dispatch({
      changes: [
        { from: space, insert: '\n' },
        { from: space + 1, insert: '\t' }
      ]
    })
    transport.reply(request, [
      {
        range: { start: { line: 0, character: space }, end: { line: 0, character: space + 1 } },
        newText: ''
      }
    ])
    expect(await pending).toBe(true)
    expect(view.state.doc.toString()).toBe(doc.replace(': ', ':\n\t'))
  })

  it('discards formatting edits that overlap a pending local change', async () => {
    const { transport, view } = await editor({ documentFormattingProvider: true })
    const pending = formatDocument(view)
    await vi.advanceTimersByTimeAsync(0)
    const request = transport.requests('textDocument/formatting')[0]!
    const space = doc.indexOf(' ')
    view.dispatch({ changes: { from: space, to: space + 1, insert: '\n' } })
    transport.reply(request, [
      {
        range: { start: { line: 0, character: space }, end: { line: 0, character: space + 1 } },
        newText: ''
      }
    ])
    expect(await pending).toBe(false)
    expect(view.state.doc.toString()).toBe(doc.replace(': ', ':\n'))
  })

  it('keeps a color typed while the presentation request is pending', async () => {
    const { transport, view } = await editor({ colorProvider: true, inlayHintProvider: true })
    await answer(transport)
    view.dom.querySelector<HTMLElement>('.cm-salp-color-swatch')!.click()
    const input = document.body.querySelector<HTMLInputElement>('input[type=color]')!
    input.value = '#00ff00'
    input.dispatchEvent(new Event('change'))
    await vi.advanceTimersByTimeAsync(0)
    const request = transport.requests('textDocument/colorPresentation')[0]!
    view.dispatch({ changes: { from: colorStart, to: colorStart + 9, insert: '"#0000ff"' } })
    transport.reply(request, [{ label: '"#00ff00"' }])
    await vi.advanceTimersByTimeAsync(0)
    expect(view.state.doc.toString()).toBe(doc.replace('#ff0000', '#0000ff'))
  })

  it('preserves insertions immediately around a picked color', async () => {
    const { transport, view } = await editor({ colorProvider: true, inlayHintProvider: true })
    await answer(transport)
    view.dom.querySelector<HTMLElement>('.cm-salp-color-swatch')!.click()
    const input = document.body.querySelector<HTMLInputElement>('input[type=color]')!
    input.value = '#00ff00'
    input.dispatchEvent(new Event('change'))
    await vi.advanceTimersByTimeAsync(0)
    const request = transport.requests('textDocument/colorPresentation')[0]!
    view.dispatch({
      changes: [
        { from: colorStart, insert: ' ' },
        { from: colorStart + 9, insert: '\n' }
      ]
    })
    transport.reply(request, [{ label: '"#00ff00"' }])
    await vi.advanceTimersByTimeAsync(0)
    expect(view.state.doc.toString()).toBe(doc.replace('"#ff0000"', ' "#00ff00"\n'))
  })

  it.each(['', '     '])('applies a picked color after inserting %j before it', async prefix => {
    const { transport, view } = await editor({ colorProvider: true })
    await vi.advanceTimersByTimeAsync(0)
    transport.reply(transport.requests('textDocument/documentColor')[0]!, [
      {
        range: {
          start: { line: 0, character: colorStart },
          end: { line: 0, character: colorStart + 9 }
        },
        color: red
      }
    ])
    await vi.advanceTimersByTimeAsync(0)
    view.dom.querySelector<HTMLElement>('.cm-salp-color-swatch')!.click()
    const input = document.body.querySelector<HTMLInputElement>('input[type=color]')!
    expect(input.value).toBe('#ff0000')
    input.value = '#00ff00'
    input.dispatchEvent(new Event('change'))
    await vi.advanceTimersByTimeAsync(0)
    const request = transport.requests('textDocument/colorPresentation')[0]!
    expect(request.params.color).toEqual({ red: 0, green: 1, blue: 0, alpha: 1 })
    expect(request.params.range).toMatchObject({ start: { character: colorStart } })
    if (prefix) view.dispatch({ changes: { from: 0, insert: prefix } })
    transport.reply(request, [{ label: '"#00ff00"' }])
    await vi.advanceTimersByTimeAsync(0)
    expect(view.state.doc.toString()).toBe(prefix + doc.replace('#ff0000', '#00ff00'))
    expect(document.body.querySelector('input[type=color]')).toBeNull()
  })
})
