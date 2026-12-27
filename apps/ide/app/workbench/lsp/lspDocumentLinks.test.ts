// @vitest-environment jsdom

import { Compartment, EditorState } from '@codemirror/state'
import { EditorView } from '@codemirror/view'
import { LSPPlugin } from '@salpland/codemirror-lsp'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { salpDocumentLinks } from './lspDocumentFeatures'

const views: EditorView[] = []
afterEach(() => {
  views.splice(0).forEach(view => view.destroy())
  vi.restoreAllMocks()
  vi.useRealTimers()
})

function fixture(initializing: Promise<null> = Promise.resolve(null)) {
  vi.useFakeTimers()
  const mapping = {
    mapPosition: vi.fn((_uri: string, position: { character: number }) => position.character)
  }
  const pending: Array<ReturnType<typeof Promise.withResolvers<unknown>>> = []
  const client = {
    initializing,
    serverCapabilities: { documentLinkProvider: true },
    sync: vi.fn(),
    cancelRequest: vi.fn(),
    request: vi.fn((_method: string, _params: object) => {
      const response = Promise.withResolvers<unknown>()
      pending.push(response)
      return response.promise
    }),
    withMapping: (run: (snapshot: typeof mapping) => Promise<unknown>) => run(mapping)
  }
  const plugin = { client, uri: 'file:///pack/a.mcfunction', reportError: vi.fn() }
  const lookup = vi.spyOn(LSPPlugin, 'get').mockReturnValue(plugin as unknown as LSPPlugin)
  const features = new Compartment()
  const view = new EditorView({
    state: EditorState.create({
      doc: 'function demo',
      extensions: [features.of(salpDocumentLinks())]
    })
  })
  views.push(view)
  return { client, pending, view, plugin, mapping, lookup, features }
}

const links = [
  {
    range: { start: { line: 0, character: 9 }, end: { line: 0, character: 13 } },
    target: 'file:///pack/demo.mcfunction'
  }
]

describe('document link request lifecycle', () => {
  it('does not resume initialization after interactive features are removed', async () => {
    const initialization = Promise.withResolvers<null>()
    const { view, features, client } = fixture(initialization.promise)
    await vi.advanceTimersByTimeAsync(650)
    view.dispatch({ effects: features.reconfigure([]) })
    initialization.resolve(null)
    await vi.advanceTimersByTimeAsync(0)
    expect(client.sync).not.toHaveBeenCalled()
    expect(client.request).not.toHaveBeenCalled()
  })

  it('coalesces edits while waiting for initialization into one current request', async () => {
    const initialization = Promise.withResolvers<null>()
    const { view, client } = fixture(initialization.promise)
    await vi.advanceTimersByTimeAsync(650)
    view.dispatch({ changes: { from: 0, insert: ' ' } })
    await vi.advanceTimersByTimeAsync(500)
    initialization.resolve(null)
    await vi.advanceTimersByTimeAsync(0)
    expect(client.request).toHaveBeenCalledOnce()
  })

  it('does not let an obsolete response map ranges or clear a newer cancellation handle', async () => {
    const { view, client, pending, mapping } = fixture()
    await vi.advanceTimersByTimeAsync(650)
    const firstParams = client.request.mock.calls[0]![1]
    view.dispatch({ changes: { from: 0, insert: ' ' } })
    expect(client.cancelRequest).toHaveBeenCalledWith(firstParams)
    await vi.advanceTimersByTimeAsync(500)
    const secondParams = client.request.mock.calls[1]![1]
    pending[0]!.resolve(links)
    await vi.advanceTimersByTimeAsync(0)
    expect(mapping.mapPosition).not.toHaveBeenCalled()
    view.dispatch({ changes: { from: 0, insert: ' ' } })
    expect(client.cancelRequest).toHaveBeenLastCalledWith(secondParams)
    expect(client.cancelRequest).toHaveBeenCalledTimes(2)
  })

  it('ignores a response when the document plugin has been replaced', async () => {
    const { pending, mapping, lookup, plugin } = fixture()
    await vi.advanceTimersByTimeAsync(650)
    lookup.mockReturnValue({ ...plugin, uri: 'file:///pack/b.mcfunction' } as unknown as LSPPlugin)
    pending[0]!.resolve(links)
    await vi.advanceTimersByTimeAsync(0)
    expect(mapping.mapPosition).not.toHaveBeenCalled()
    expect(plugin.reportError).not.toHaveBeenCalled()
  })

  it('handles failed initialization without an unhandled continuation', async () => {
    const initialization = Promise.withResolvers<null>()
    const { client, plugin } = fixture(initialization.promise)
    await vi.advanceTimersByTimeAsync(650)
    const error = new Error('Initialization failed')
    initialization.reject(error)
    await vi.advanceTimersByTimeAsync(0)
    expect(client.request).not.toHaveBeenCalled()
    expect(plugin.reportError).toHaveBeenCalledWith('Document link request failed', error, {
      nonBlocking: true
    })
  })
})

describe('document link presentation', () => {
  it('marks links without a fallback tooltip', async () => {
    const { view, pending } = fixture()
    await vi.advanceTimersByTimeAsync(650)
    pending[0]!.resolve(links)
    await vi.advanceTimersByTimeAsync(0)
    const link = view.contentDOM.querySelector('.cm-salp-document-link')
    expect(link?.textContent).toBe('demo')
    expect(link?.hasAttribute('title')).toBe(false)
  })

  it('flags the editor only while Ctrl/Cmd is held', () => {
    const { view } = fixture()
    const flagged = () => view.dom.classList.contains('cm-salp-link-modifier')
    view.contentDOM.dispatchEvent(new KeyboardEvent('keydown', { key: 'Meta', metaKey: true }))
    expect(flagged()).toBe(true)
    view.contentDOM.dispatchEvent(new KeyboardEvent('keyup', { key: 'Meta' }))
    expect(flagged()).toBe(false)
    view.contentDOM.dispatchEvent(new MouseEvent('mousemove', { ctrlKey: true, bubbles: true }))
    expect(flagged()).toBe(true)
    view.contentDOM.dispatchEvent(
      new MouseEvent('mousemove', { ctrlKey: true, altKey: true, bubbles: true })
    )
    expect(flagged()).toBe(false)
  })

  it('clears the flag when Ctrl/Cmd is released outside the editor', () => {
    const { view } = fixture()
    const flagged = () => view.dom.classList.contains('cm-salp-link-modifier')
    view.contentDOM.dispatchEvent(new MouseEvent('mousemove', { ctrlKey: true, bubbles: true }))
    expect(flagged()).toBe(true)
    document.body.dispatchEvent(new KeyboardEvent('keyup', { key: 'Control', bubbles: true }))
    expect(flagged()).toBe(false)
  })
})
