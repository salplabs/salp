// @vitest-environment jsdom

import { EditorState } from '@codemirror/state'
import { EditorView, ViewUpdate } from '@codemirror/view'
import {
  hoverSections,
  hoverTooltips,
  LSPClient,
  lspTooltipSource,
  type HoverSection
} from '@salpland/codemirror-lsp'
import type { Extension } from '@codemirror/state'
import type { ServerCapabilities } from 'vscode-languageserver-protocol'
import { describe, expect, it, vi } from 'vitest'
import { FeatureTransport, useLspTimers } from '../../../test/lspTransport'
import { salpSemanticHighlighting } from './lspSemanticHighlighting'

const cleanup = useLspTimers()

function mockViewport(view: EditorView) {
  let visible = { from: view.state.doc.line(50).from, to: view.state.doc.line(60).to }
  const visibleRanges = vi.spyOn(view, 'visibleRanges', 'get').mockImplementation(() => [visible])
  cleanup.push(() => visibleRanges.mockRestore())
  return (from: number, to: number) => {
    visible = { from: view.state.doc.line(from).from, to: view.state.doc.line(to).to }
    const changed = vi.spyOn(ViewUpdate.prototype, 'viewportChanged', 'get').mockReturnValue(true)
    try {
      view.dispatch({ selection: { anchor: visible.from } })
    } finally {
      changed.mockRestore()
    }
  }
}

async function editor(
  capabilities: ServerCapabilities,
  initialize = true,
  doc = 'return 1',
  extra: Extension = []
) {
  const transport = new FeatureTransport()
  const client = new LSPClient()
  client.connect(transport)
  cleanup.push(() => client.disconnect())
  if (initialize) {
    transport.reply(transport.messages[0]!, {
      capabilities: { textDocumentSync: 2, ...capabilities }
    })
    await client.initializing
  }
  const view = new EditorView({
    state: EditorState.create({
      doc,
      extensions: [
        client.plugin('file:///pack/a.molang', 'molang'),
        hoverTooltips(),
        extra,
        salpSemanticHighlighting('file:///pack/a.molang')
      ]
    })
  })
  cleanup.push(() => view.destroy())
  return { client, transport, view }
}

const legend = { tokenTypes: ['keyword'], tokenModifiers: [] }

describe('semantic token scheduling', () => {
  it('does not request unsupported semantic features', async () => {
    const { transport } = await editor({})
    await vi.advanceTimersByTimeAsync(700)
    expect(transport.messages.filter(message => message.method.includes('semanticTokens'))).toEqual(
      []
    )
  })

  it('treats an empty range result as valid without issuing a full-document request', async () => {
    const { transport } = await editor({
      semanticTokensProvider: { legend, range: true, full: true }
    })
    await vi.advanceTimersByTimeAsync(700)
    const request = transport.requests('textDocument/semanticTokens/range')[0]!
    expect(request).toBeDefined()
    transport.reply(request, { data: [] })
    await vi.advanceTimersByTimeAsync(0)
    expect(transport.requests('textDocument/semanticTokens/full')).toHaveLength(0)
  })

  it('reuses padded tokens while scrolling inside coverage and refreshes beyond it', async () => {
    const { transport, view } = await editor(
      { semanticTokensProvider: { legend, range: true } },
      true,
      Array.from({ length: 200 }, () => 'return 1').join('\n')
    )
    const moveViewport = mockViewport(view)
    await vi.advanceTimersByTimeAsync(700)
    const first = transport.requests('textDocument/semanticTokens/range')[0]!
    expect(first.params.range).toEqual({
      start: { line: 9, character: 0 },
      end: { line: 99, character: 8 }
    })
    transport.reply(first, { data: [] })
    await vi.advanceTimersByTimeAsync(0)

    moveViewport(51, 61)
    await vi.advanceTimersByTimeAsync(150)
    expect(transport.requests('textDocument/semanticTokens/range')).toHaveLength(1)

    moveViewport(110, 120)
    await vi.advanceTimersByTimeAsync(150)
    expect(transport.requests('textDocument/semanticTokens/range')).toHaveLength(2)
    transport.reply(transport.requests('textDocument/semanticTokens/range')[1]!, { data: [] })
    await vi.advanceTimersByTimeAsync(0)
    moveViewport(50, 60)
    await vi.advanceTimersByTimeAsync(150)
    // Coverage from both nearby requests remains valid, even with no tokens.
    expect(transport.requests('textDocument/semanticTokens/range')).toHaveLength(2)
  })

  it('ignores a distant response after returning to already cached coverage', async () => {
    const { transport, view } = await editor(
      { semanticTokensProvider: { legend, range: true } },
      true,
      Array.from({ length: 400 }, () => 'return 1').join('\n')
    )
    const moveViewport = mockViewport(view)
    await vi.advanceTimersByTimeAsync(700)
    transport.reply(transport.requests('textDocument/semanticTokens/range')[0]!, { data: [] })
    await vi.advanceTimersByTimeAsync(0)
    moveViewport(200, 210)
    await vi.advanceTimersByTimeAsync(150)
    const distant = transport.requests('textDocument/semanticTokens/range')[1]!
    moveViewport(50, 60)
    await vi.advanceTimersByTimeAsync(150)
    transport.reply(distant, { data: [] })
    await vi.advanceTimersByTimeAsync(0)
    moveViewport(51, 61)
    await vi.advanceTimersByTimeAsync(150)
    expect(transport.requests('textDocument/semanticTokens/range')).toHaveLength(2)
  })

  it('uses full requests for full-only servers and retains delta state across edits', async () => {
    const { transport, view } = await editor({
      semanticTokensProvider: { legend, full: { delta: true } }
    })
    await vi.advanceTimersByTimeAsync(700)
    expect(transport.requests('textDocument/semanticTokens/range')).toHaveLength(0)
    transport.reply(transport.requests('textDocument/semanticTokens/full')[0]!, {
      resultId: 'one',
      data: []
    })
    await vi.advanceTimersByTimeAsync(0)

    view.dispatch({ changes: { from: 8, insert: '0' } })
    await vi.advanceTimersByTimeAsync(500)
    const delta = transport.requests('textDocument/semanticTokens/full/delta')[0]!
    expect(delta.params.previousResultId).toBe('one')
    transport.reply(delta, { resultId: 'two', edits: [] })
    await vi.advanceTimersByTimeAsync(0)
  })

  it('does not issue delta requests unless the server advertised them', async () => {
    const { transport, view } = await editor({ semanticTokensProvider: { legend, full: true } })
    await vi.advanceTimersByTimeAsync(700)
    transport.reply(transport.requests('textDocument/semanticTokens/full')[0]!, {
      resultId: 'one',
      data: []
    })
    await vi.advanceTimersByTimeAsync(0)
    view.dispatch({ changes: { from: 8, insert: '0' } })
    await vi.advanceTimersByTimeAsync(500)
    expect(transport.requests('textDocument/semanticTokens/full')).toHaveLength(2)
    expect(transport.requests('textDocument/semanticTokens/full/delta')).toHaveLength(0)
  })

  it('cancels obsolete analysis immediately on edits', async () => {
    const { transport, view } = await editor({ semanticTokensProvider: { legend, range: true } })
    await vi.advanceTimersByTimeAsync(700)
    const request = transport.requests('textDocument/semanticTokens/range')[0]!
    view.dispatch({ changes: { from: 8, insert: '0' } })
    await vi.advanceTimersByTimeAsync(0)
    expect(transport.requests('$/cancelRequest').map(message => message.params.id)).toContain(
      request.id
    )
    transport.reply(request, { data: [] })
    await vi.advanceTimersByTimeAsync(500)
    expect(transport.requests('textDocument/semanticTokens/range')).toHaveLength(2)
  })

  it('does not resume analysis after initialization if its editor was destroyed', async () => {
    const { transport, view, client } = await editor({}, false)
    await vi.advanceTimersByTimeAsync(700)
    view.destroy()
    transport.reply(transport.messages[0]!, {
      capabilities: { semanticTokensProvider: { legend, range: true } }
    })
    await client.initializing
    await vi.advanceTimersByTimeAsync(0)
    expect(transport.requests('textDocument/semanticTokens/range')).toHaveLength(0)
  })
})

describe('hover lifecycle', () => {
  it('cancels a superseded hover and ignores its late reply', async () => {
    const { transport, view } = await editor({ hoverProvider: true })
    const first = lspTooltipSource(view, 0)
    await vi.advanceTimersByTimeAsync(0)
    const firstRequest = transport.requests('textDocument/hover')[0]!
    const second = lspTooltipSource(view, 2)
    await vi.advanceTimersByTimeAsync(0)
    expect(transport.requests('$/cancelRequest')[0]?.params.id).toBe(firstRequest.id)
    transport.reply(firstRequest, { contents: 'obsolete' })
    transport.reply(transport.requests('textDocument/hover')[1]!, { contents: 'current' })
    expect(await first).toBeNull()
    expect((await second)?.pos).toBe(2)
  })

  it.each(['edit', 'leave', 'destroy'] as const)(
    'discards hover results after %s',
    async action => {
      const { transport, view } = await editor({ hoverProvider: true })
      const result = lspTooltipSource(view, 0)
      await vi.advanceTimersByTimeAsync(0)
      const request = transport.requests('textDocument/hover')[0]!
      if (action === 'edit') view.dispatch({ changes: { from: 0, insert: 'x' } })
      else if (action === 'leave') view.contentDOM.dispatchEvent(new MouseEvent('mouseleave'))
      else view.destroy()
      await vi.advanceTimersByTimeAsync(0)
      expect(transport.requests('$/cancelRequest')[0]?.params.id).toBe(request.id)
      transport.reply(request, { contents: 'obsolete' })
      expect(await result).toBeNull()
    }
  )

  describe('host hover sections', () => {
    const media = () => Object.assign(document.createElement('div'), { className: 'media' })
    const section = (): HoverSection => ({
      from: 1,
      to: 5,
      markdown: '### Texture\n\n**`a`**',
      media: media()
    })

    it('places the section media under the server card kicker', async () => {
      const { transport, view } = await editor(
        { hoverProvider: true },
        true,
        'return 1',
        hoverSections.of(section)
      )
      const result = lspTooltipSource(view, 2)
      await vi.advanceTimersByTimeAsync(0)
      transport.reply(transport.requests('textDocument/hover')[0]!, {
        contents: { kind: 'markdown', value: '### Item\n\n**`x`**' }
      })
      const dom = (await result)!.create(view).dom
      expect(dom.firstElementChild?.tagName).toBe('H3')
      expect(dom.firstElementChild?.nextElementSibling?.className).toBe('media')
      expect(dom.textContent).toContain('Item')
    })

    it('builds the card from the section when the server has no hover', async () => {
      const { transport, view } = await editor(
        { hoverProvider: true },
        true,
        'return 1',
        hoverSections.of(section)
      )
      const result = lspTooltipSource(view, 2)
      await vi.advanceTimersByTimeAsync(0)
      transport.reply(transport.requests('textDocument/hover')[0]!, null)
      const tooltip = (await result)!
      expect([tooltip.pos, tooltip.end]).toEqual([1, 5])
      expect(tooltip.create(view).dom.textContent).toContain('Texture')
    })
  })
})
