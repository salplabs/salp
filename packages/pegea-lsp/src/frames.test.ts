// @vitest-environment jsdom
import { EditorDocument, EditorModel, EditorView, plainText } from '@salpland/pegea'
import type { ServerCapabilities } from 'vscode-languageserver-protocol'
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from 'vite-plus/test'
import { LanguageClient } from '.'
// The client loads it once an editor is there, which takes real time.
import './local'
import { TestServer } from './testServer'

const URI = 'file:///a.txt'
const COLORS = 'textDocument/semanticTokens/range'

beforeEach(() => {
  vi.useFakeTimers()
  vi.stubGlobal('matchMedia', () => ({
    matches: false,
    addEventListener() {},
    removeEventListener() {}
  }))
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
    }
  )
  Object.defineProperty(HTMLElement.prototype, 'clientWidth', {
    configurable: true,
    get: () => 800
  })
  Object.defineProperty(HTMLElement.prototype, 'clientHeight', {
    configurable: true,
    get: () => 400
  })
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

async function open(text: string, capabilities: ServerCapabilities) {
  const client = new LanguageClient(
    { rootUri: null },
    { openFile: vi.fn(), openPage: vi.fn(), openLink: vi.fn() }
  )
  const server = new TestServer(true, capabilities)
  await client.connect(server)
  const model = new EditorModel(new EditorDocument(text, plainText))
  const view = new EditorView(document.body, model)
  const features = client.attach(view, URI, 'plaintext', { openLocations: vi.fn() })
  onTestFinished(() => {
    features.dispose()
    view.dispose()
  })
  await vi.advanceTimersByTimeAsync(1000)
  let frames = 0
  view.onRendered(() => frames++)
  const edit = (from: number, to: number, insert: string) => {
    model.edit({ changes: [{ from, to, insert: model.text.create(insert) }] })
    view.flush()
  }
  /** The frames that the answer after an edit leads to. */
  const framesOf = async (method: string, result: unknown) => {
    edit(model.text.length, model.text.length, 'x')
    await vi.advanceTimersByTimeAsync(1000)
    frames = 0
    server.answer(method, result)
    await vi.advanceTimersByTimeAsync(100)
    return frames
  }
  return { model, view, edit, framesOf }
}

it('draws colors again only if the server has others', async () => {
  const { framesOf } = await open('one two\nthree', {
    semanticTokensProvider: {
      legend: { tokenTypes: ['keyword', 'string'], tokenModifiers: [] },
      range: true
    }
  })
  expect(await framesOf(COLORS, { data: [0, 0, 3, 0, 0, 1, 0, 5, 1, 0] })).toBe(1)
  expect(await framesOf(COLORS, { data: [0, 0, 3, 0, 0, 1, 0, 5, 1, 0] })).toBe(0)
  expect(await framesOf(COLORS, { data: [0, 0, 3, 1, 0, 1, 0, 5, 1, 0] })).toBe(1)
  expect(await framesOf(COLORS, { data: [0, 0, 3, 1, 0] })).toBe(1)
})
