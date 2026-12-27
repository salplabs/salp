// @vitest-environment jsdom

import { EditorState, Transaction } from '@codemirror/state'
import { EditorView, showTooltip } from '@codemirror/view'
import {
  LSPPlugin,
  LSPRequestCancelledError,
  closeSignatureHelp,
  nextSignature,
  prevSignature,
  showSignatureHelp,
  signatureHelp
} from '@salpland/codemirror-lsp'
import { afterEach, describe, expect, it, vi } from 'vitest'

Object.defineProperty(Range.prototype, 'getClientRects', { configurable: true, value: () => [] })

const cleanups: (() => void)[] = []
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup()
  vi.useRealTimers()
})

const help = {
  signatures: [{ label: 'fn(value)', parameters: [{ label: 'value' }] }],
  activeParameter: 0
}

function fixture() {
  const parent = document.createElement('div')
  document.body.append(parent)
  const view = new EditorView({
    parent,
    state: EditorState.create({
      doc: 'fn',
      selection: { anchor: 2 },
      extensions: [signatureHelp()]
    })
  })
  const request = vi.fn().mockResolvedValue(help)
  const cancelRequest = vi.fn()
  const reportError = vi.fn()
  const plugin = {
    view,
    uri: 'file:///pack/example.molang',
    client: {
      hasCapability: vi.fn().mockReturnValue(true),
      sync: vi.fn(),
      request,
      cancelRequest,
      serverCapabilities: {
        signatureHelpProvider: { triggerCharacters: ['('], retriggerCharacters: [','] }
      }
    },
    toPosition: (position: number) => ({ line: 0, character: position }),
    reportError
  } as unknown as LSPPlugin
  const getPlugin = vi.spyOn(LSPPlugin, 'get').mockReturnValue(plugin)
  cleanups.push(() => {
    view.destroy()
    parent.remove()
    getPlugin.mockRestore()
  })
  const type = (text: string) => {
    const from = view.state.selection.main.head
    view.dispatch({
      changes: { from, insert: text },
      selection: { anchor: from + text.length },
      annotations: Transaction.userEvent.of('input.type')
    })
  }
  const tooltipText = () =>
    view.state
      .facet(showTooltip)
      .filter(value => value !== null)
      .map(value => value.create(view).dom.textContent)
      .join('')
  return { view, request, cancelRequest, reportError, type, tooltipText }
}

async function settle() {
  await Promise.resolve()
  await Promise.resolve()
  await Promise.resolve()
}

describe('signature help lifecycle', () => {
  it('cancels a request after typing and ignores its late response', async () => {
    const pending = Promise.withResolvers<typeof help>()
    const test = fixture()
    test.request.mockReturnValue(pending.promise)
    test.type('(')
    expect(test.request).toHaveBeenCalledTimes(1)
    test.type('x')
    expect(test.cancelRequest).toHaveBeenCalledWith(test.request.mock.calls[0]?.[1])
    pending.resolve(help)
    await settle()
    expect(test.tooltipText()).toBe('')
  })

  it('cancels superseded requests and keeps the latest signature visible', async () => {
    const older = Promise.withResolvers<typeof help>()
    const test = fixture()
    test.request
      .mockReturnValueOnce(older.promise)
      .mockResolvedValueOnce({ signatures: [{ label: 'latest(value)' }] })
    expect(showSignatureHelp(test.view)).toBe(true)
    expect(showSignatureHelp(test.view)).toBe(true)
    expect(test.cancelRequest).toHaveBeenCalledWith(test.request.mock.calls[0]?.[1])
    await settle()
    expect(test.tooltipText()).toBe('latest(value)')
    older.resolve(help)
    await settle()
    expect(test.tooltipText()).toBe('latest(value)')
  })

  it('Escape clears a queued refresh so dismissed help stays closed', async () => {
    vi.useFakeTimers()
    const test = fixture()
    test.view.focus()
    showSignatureHelp(test.view)
    await settle()
    expect(test.tooltipText()).toBe('fn(value)')
    test.view.dispatch({ selection: { anchor: 1 } })
    const escape = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
    test.view.contentDOM.dispatchEvent(escape)
    expect(escape.defaultPrevented).toBe(true)
    expect(test.tooltipText()).toBe('')
    await vi.advanceTimersByTimeAsync(300)
    expect(test.request).toHaveBeenCalledTimes(1)
  })

  it('dismisses pending help before a tooltip has appeared', async () => {
    const pending = Promise.withResolvers<typeof help>()
    const test = fixture()
    test.request.mockReturnValue(pending.promise)
    showSignatureHelp(test.view)
    expect(closeSignatureHelp(test.view)).toBe(true)
    expect(test.cancelRequest).toHaveBeenCalledTimes(1)
    pending.resolve(help)
    await settle()
    expect(test.tooltipText()).toBe('')
    expect(closeSignatureHelp(test.view)).toBe(false)
  })

  it('cancels pending work when the view is destroyed', async () => {
    const pending = Promise.withResolvers<typeof help>()
    const test = fixture()
    test.request.mockReturnValue(pending.promise)
    showSignatureHelp(test.view)
    test.view.destroy()
    expect(test.cancelRequest).toHaveBeenCalledWith(test.request.mock.calls[0]?.[1])
    pending.resolve(help)
    await settle()
    expect(test.reportError).not.toHaveBeenCalled()
  })

  it('catches automatic failures without interrupting typing', async () => {
    const test = fixture()
    const error = new Error('server unavailable')
    test.request.mockRejectedValue(error)
    test.type('(')
    await settle()
    expect(test.reportError).toHaveBeenCalledWith('Signature request failed', error, {
      nonBlocking: true
    })
  })

  it('silently handles expected cancellation errors', async () => {
    const test = fixture()
    test.request.mockRejectedValue(new LSPRequestCancelledError('textDocument/signatureHelp'))
    showSignatureHelp(test.view)
    await settle()
    expect(test.reportError).not.toHaveBeenCalled()
  })

  it('updates the active overload when an explicit request selects another signature', async () => {
    const test = fixture()
    const signatures = [{ label: 'fn(value)' }, { label: 'fn(value, other)' }]
    test.request
      .mockResolvedValueOnce({ signatures, activeSignature: 0 })
      .mockResolvedValueOnce({ signatures, activeSignature: 1 })
    showSignatureHelp(test.view)
    await settle()
    expect(test.tooltipText()).toBe('1/2fn(value)')
    showSignatureHelp(test.view)
    await settle()
    expect(test.tooltipText()).toBe('2/2fn(value, other)')
  })

  it('allows shared keymaps to run before signature help is installed', () => {
    const view = new EditorView({ state: EditorState.create() })
    try {
      expect(nextSignature(view)).toBe(false)
      expect(prevSignature(view)).toBe(false)
      expect(closeSignatureHelp(view)).toBe(false)
    } finally {
      view.destroy()
    }
  })
})
