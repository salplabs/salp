// @vitest-environment jsdom

import { foldService } from '@codemirror/language'
import { EditorState } from '@codemirror/state'
import { foldingCapabilities, LSPClient, serverFolding } from '@salpland/codemirror-lsp'
import { EditorView } from '@codemirror/view'
import { afterEach, describe, expect, it, vi } from 'vitest'

class ViewportTransport {
  subscriber?: (message: string) => void
  requests: Array<{ method: string; params: unknown }> = []

  subscribe(handler: (message: string) => void) {
    this.subscriber = handler
  }
  unsubscribe() {
    this.subscriber = undefined
  }
  send(message: string) {
    const payload = JSON.parse(message) as { id?: number; method: string; params?: unknown }
    if (payload.id == null) return
    this.requests.push({ method: payload.method, params: payload.params })
    const result =
      payload.method === 'initialize'
        ? { capabilities: { textDocumentSync: 2, foldingRangeProvider: true } }
        : payload.method === 'textDocument/foldingRange'
          ? [{ startLine: 0, endLine: 2 }]
          : null
    this.respond(payload.id, result)
  }

  respond(id: number, result: unknown) {
    queueMicrotask(() => this.subscriber?.(JSON.stringify({ jsonrpc: '2.0', id, result })))
  }
}

afterEach(() => vi.useRealTimers())

function mountFoldingEditor(client: LSPClient) {
  const parent = document.createElement('div')
  document.body.append(parent)
  const view = new EditorView({
    parent,
    state: EditorState.create({
      doc: 'first\nvalue\nthird',
      extensions: [
        client.plugin('file:///pack/functions/a.mcfunction', 'mcfunction'),
        serverFolding()
      ]
    })
  })
  return { parent, view }
}

describe('viewport LSP features', () => {
  it('requests folding ranges and projects them into CodeMirror', async () => {
    vi.useFakeTimers()
    const transport = new ViewportTransport()
    const client = new LSPClient({ extensions: [foldingCapabilities] })
    client.connect(transport)
    await vi.runAllTimersAsync()
    await client.initializing

    const { parent, view } = mountFoldingEditor(client)
    try {
      await vi.runAllTimersAsync()
      await Promise.resolve()

      expect(
        transport.requests.some(request => request.method === 'textDocument/foldingRange')
      ).toBe(true)

      const services = view.state.facet(foldService)
      expect(services[0]?.(view.state, 0, view.state.doc.line(1).to)).toEqual({
        from: view.state.doc.line(1).to,
        to: view.state.doc.line(3).to
      })
    } finally {
      view.destroy()
      client.disconnect()
      parent.remove()
    }
  })

  it('keeps timed-out background features out of blocking editor dialogs', async () => {
    vi.useFakeTimers()
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const transport = new ViewportTransport()
    const send = transport.send.bind(transport)
    transport.send = (message: string) => {
      const payload = JSON.parse(message) as { method: string }
      if (payload.method === 'initialize') send(message)
      // Deliberately leave folding requests unanswered.
    }
    const client = new LSPClient({
      timeout: 10,
      extensions: [foldingCapabilities]
    })
    client.connect(transport)
    await vi.advanceTimersByTimeAsync(0)
    await client.initializing

    const { parent, view } = mountFoldingEditor(client)
    try {
      await vi.advanceTimersByTimeAsync(20)
      await Promise.resolve()

      expect(warning).toHaveBeenCalled()
      expect(parent.querySelector('.cm-dialog')).toBeNull()
      expect(parent.textContent).not.toContain('Request timed out')
    } finally {
      view.destroy()
      client.disconnect()
      parent.remove()
      warning.mockRestore()
    }
  })
})
