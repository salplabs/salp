// @vitest-environment jsdom
import { EditorDocument, EditorModel, EditorView, plainText } from '@salpland/pegea'
import type { ServerCapabilities } from 'vscode-languageserver-protocol'
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from 'vite-plus/test'
import { LanguageClient } from '.'
// The client loads it once an editor is there, which takes real time.
import './local'
import { TestServer } from './testServer'

const URI = 'file:///a.txt'
const FOLDS = 'textDocument/foldingRange'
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

it('draws again only if other lines can be folded', async () => {
  const { view, edit, framesOf } = await open('a {\nb\n}\nc\nd', { foldingRangeProvider: true })
  expect(await framesOf(FOLDS, [{ startLine: 0, endLine: 2 }])).toBe(1)
  expect(view.foldSource!(0)).toBe(2)
  // A line more inside of it, and it is as long as the server will say.
  edit(5, 5, '\nb')
  expect(view.foldSource!(0)).toBe(3)
  expect(await framesOf(FOLDS, [{ startLine: 0, endLine: 3 }])).toBe(0)
  expect(await framesOf(FOLDS, [{ startLine: 0, endLine: 2 }])).toBe(1)
  expect(await framesOf(FOLDS, null)).toBe(1)
  expect(await framesOf(FOLDS, [])).toBe(0)
  expect(view.foldSource!(0)).toBe(0)
})

it('keeps the last of the folds that start in one line', async () => {
  const { view, framesOf } = await open('a\nb\nc\nd', { foldingRangeProvider: true })
  await framesOf(FOLDS, [
    { startLine: 1, endLine: 2 },
    { startLine: 0, endLine: 3 },
    { startLine: 0, endLine: 1 }
  ])
  expect([0, 1, 2, 3].map(view.foldSource!)).toEqual([1, 1, 0, 0])
})

/** From each line with a bracket that opens to the one with its partner. */
function foldsOf(text: string) {
  const open: number[] = []
  const folds: { startLine: number; endLine: number }[] = []
  for (const [line, content] of text.split('\n').entries()) {
    if (content.includes('{')) open.push(line)
    if (content.includes('}')) folds.push({ startLine: open.pop()!, endLine: line })
  }
  return folds
}

it('moves folds along with edits to where the server finds them', async () => {
  let seed = 11
  const random = (below: number) => (seed = (seed * 48271) % 2147483647) % below
  const block = (depth: number): string =>
    depth ? `x {\nword\n${block(depth - 1)}\nword word\n}\nword` : 'word\nword'
  const { model, view, edit, framesOf } = await open(
    Array.from({ length: 6 }, () => block(3)).join('\n'),
    { foldingRangeProvider: true }
  )
  const lengths = (folds: ReturnType<typeof foldsOf>) => {
    const byLine = Array<number>(model.text.lines).fill(0)
    for (const { startLine, endLine } of folds) byLine[startLine] = endLine - startLine
    return byLine
  }
  const shown = () => Array.from({ length: model.text.lines }, (_, line) => view.foldSource!(line))
  await framesOf(FOLDS, foldsOf(model.text.toString()))
  let checked = 0
  for (let round = 0; round < 400; round++) {
    const { text } = model
    const from = random(text.length)
    const to = Math.min(text.length, from + (random(2) ? random(12) : 0))
    if (/[{}]/.test(text.slice(from, to))) continue
    const insert = ['a', '\n', 'b\nc', '', '\n\n'][random(5)]!
    // Where the first or last line of a fold is torn apart, only the server knows what is left.
    const isTorn = [text.lineAt(from), text.lineAt(to)].some(line =>
      /[{}]/.test(text.slice(text.lineStart(line), text.lineEnd(line)))
    )
    edit(from, to, insert)
    const folds = foldsOf(model.text.toString())
    if (isTorn) await framesOf(FOLDS, folds)
    else checked++
    expect(shown()).toEqual(lengths(folds))
  }
  expect(checked).toBeGreaterThan(100)
})

it('moves a fold with Enter around its first and last line', async () => {
  const { model, view, edit, framesOf } = await open('x {\nword\n}', { foldingRangeProvider: true })
  const at = (part: string) => model.text.toString().indexOf(part)
  await framesOf(FOLDS, [{ startLine: 0, endLine: 2 }])
  edit(at('{') + 1, at('{') + 1, '\n')
  expect(view.foldSource!(0)).toBe(3)
  edit(at('}'), at('}'), '\n')
  expect(view.foldSource!(0)).toBe(4)
  edit(0, 0, '\n')
  expect(view.foldSource!(1)).toBe(4)
  edit(at('}') + 1, at('}') + 1, ',')
  expect(view.foldSource!(1)).toBe(4)
})
