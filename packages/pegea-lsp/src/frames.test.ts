// @vitest-environment jsdom
import { EditorDocument, EditorModel, EditorView, MarkBuffer, plainText } from '@salplabs/pegea'
import type { ServerCapabilities } from 'vscode-languageserver-protocol'
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from 'vite-plus/test'
import { LanguageClient } from '.'
// The client loads it once an editor is there, which takes real time.
import './local'
import { TestServer } from './testServer'

const URI = 'file:///a.txt'
const FOLDS = 'textDocument/foldingRange'
const COLORS = 'textDocument/semanticTokens/range'
const HINTS = 'textDocument/inlayHint'
const BOXES = 'textDocument/documentColor'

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
  return { client, server, model, view, features, edit, framesOf }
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

it('shows a file again with its colors in the first frame', async () => {
  // Touch devices have an element for each color.
  vi.stubGlobal('matchMedia', () => ({
    matches: true,
    addEventListener() {},
    removeEventListener() {}
  }))
  const { client, server, model, view, features, framesOf } = await open('one two\nthree', {
    semanticTokensProvider: { legend: { tokenTypes: ['keyword'], tokenModifiers: [] }, range: true }
  })
  const { document } = model
  const attach = () => client.attach(view, URI, 'plaintext', { openLocations: vi.fn() })
  const show = (shown: EditorDocument) => {
    view.open(new EditorModel(shown))
    return attach()
  }
  /** What has the color of keywords on the screen. */
  const colored = () =>
    Array.from(view.content.querySelectorAll('.salp-code-keyword'), part => part.textContent)
  await framesOf(COLORS, { data: [0, 4, 3, 0, 0] })
  expect(colored()).toEqual(['two'])
  // The project keeps a file open while it has a tab.
  const close = client.open(URI, 'plaintext', document)
  features.dispose()
  view.open(new EditorModel(new EditorDocument('other', plainText)))
  view.flush()
  expect(colored()).toEqual([])
  document.edit({ changes: [{ from: 0, to: 0, insert: document.text.create('a ') }] })
  const again = show(document)
  view.flush()
  expect(colored()).toEqual(['two'])
  // The server says the same, which takes no other frame.
  await vi.advanceTimersByTimeAsync(1000)
  let frames = 0
  view.onRendered(() => frames++)
  server.answer(COLORS, { data: [0, 6, 3, 0, 0] })
  await vi.advanceTimersByTimeAsync(100)
  expect(frames).toBe(0)
  // They are gone with the last one who has the file open.
  again.dispose()
  close()
  const last = show(document)
  view.flush()
  expect(colored()).toEqual([])
  last.dispose()
})

/** Rows with their labels in between, as they are on the screen. */
const rowsOf = (view: EditorView) =>
  Array.from({ length: view.model.text.lines }, (_, line) => {
    const row = view.rows.all.find(row => row.line === line)!
    let shown = row.text
    for (let index = row.labels.length - 1; index >= 0; index--) {
      const at = row.labelOffsets[index]!
      shown = `${shown.slice(0, at)}[${row.labels[index]!.text}]${shown.slice(at)}`
    }
    return shown
  })

const hint = (line: number, character: number, label: string) => ({
  position: { line, character },
  label
})
const box = (line: number, start: number, end: number, red = 1) => ({
  range: { start: { line, character: start }, end: { line, character: end } },
  color: { red, green: 0, blue: 0, alpha: 1 }
})

it('shows a file again with its labels in the first frame', async () => {
  const { client, server, model, view, features } = await open('one #f00\ntwo', {
    inlayHintProvider: true,
    colorProvider: true
  })
  const { document } = model
  const other = new EditorDocument('other', plainText)
  const show = (shown: EditorDocument, uri = URI) => {
    view.open(new EditorModel(shown))
    return client.attach(view, uri, 'plaintext', { openLocations: vi.fn() })
  }
  let frames = 0
  view.onRendered(() => frames++)
  server.answer(HINTS, [hint(0, 3, 'uno'), hint(1, 3, 'dos')])
  server.answer(BOXES, [box(0, 4, 8)])
  await vi.advanceTimersByTimeAsync(100)
  expect(rowsOf(view)).toEqual(['one[ uno] [  ]#f00', 'two[ dos]'])
  // The project keeps a file open while it has a tab.
  const close = client.open(URI, 'plaintext', document)
  features.dispose()
  const between = show(other, 'file:///b.txt')
  view.flush()
  expect(rowsOf(view)).toEqual(['other'])
  // Nobody shows it while it is edited: in front of labels, and where one of them is.
  const edit = (from: number, to: number, insert: string) =>
    document.edit({ changes: [{ from, to, insert: document.text.create(insert) }] })
  edit(0, 0, 'a\nb ')
  edit(document.text.length - 2, document.text.length, '')
  between.dispose()
  const again = show(document)
  view.flush()
  const shown = ['a', 'b one[ uno] [  ]#f00', 't[ dos]']
  expect(rowsOf(view)).toEqual(shown)
  await vi.advanceTimersByTimeAsync(1000)
  frames = 0
  // The server says the same, which moves nothing and takes no other frame.
  server.answer(HINTS, [hint(1, 5, 'uno'), hint(2, 1, 'dos')])
  server.answer(BOXES, [box(1, 6, 10)])
  await vi.advanceTimersByTimeAsync(100)
  expect(frames).toBe(0)
  expect(rowsOf(view)).toEqual(shown)
  // They are gone with the last one who has the file open.
  again.dispose()
  close()
  const last = show(document)
  view.flush()
  expect(rowsOf(view)).toEqual(['a', 'b one #f00', 't'])
  last.dispose()
})

it('draws labels again if only their places are different', async () => {
  const { view, framesOf } = await open('one two', { inlayHintProvider: true })
  expect(await framesOf(HINTS, [hint(0, 3, 'a')])).toBe(1)
  expect(await framesOf(HINTS, [hint(0, 3, 'a')])).toBe(0)
  expect(await framesOf(HINTS, [hint(0, 7, 'a')])).toBe(1)
  expect(rowsOf(view)).toEqual(['one two[ a]xxx'])
  expect(await framesOf(HINTS, null)).toBe(1)
  expect(await framesOf(HINTS, [])).toBe(0)
})

it('gives each view of a file its own hints, and the same colors', async () => {
  const { client, server, model, view } = await open('one #f00', {
    inlayHintProvider: true,
    colorProvider: true
  })
  server.answer(HINTS, [hint(0, 3, 'uno')])
  server.answer(BOXES, [box(0, 4, 8)])
  await vi.advanceTimersByTimeAsync(100)
  const other = new EditorView(document.body, new EditorModel(model.document))
  const features = client.attach(other, URI, 'plaintext', { openLocations: vi.fn() })
  other.flush()
  expect(rowsOf(other)).toEqual(['one [  ]#f00'])
  await vi.advanceTimersByTimeAsync(1000)
  server.answer(HINTS, null)
  await vi.advanceTimersByTimeAsync(100)
  expect(rowsOf(view)).toEqual(['one[ uno] [  ]#f00'])
  features.dispose()
  other.dispose()
})

it('writes a picked color after the view that asked for the boxes is gone', async () => {
  const { client, server, model, view, features } = await open('one #f00 two', {
    colorProvider: true
  })
  server.answer(BOXES, [box(0, 4, 8)])
  await vi.advanceTimersByTimeAsync(100)
  const close = client.open(URI, 'plaintext', model.document)
  features.dispose()
  const other = new EditorView(document.body, new EditorModel(model.document))
  const again = client.attach(other, URI, 'plaintext', { openLocations: vi.fn() })
  other.flush()
  const [label] = other.rows.all[0]!.labels
  label!.onClick!(4)
  const input = document.querySelector<HTMLInputElement>('input[type=color]')!
  expect(input.value).toBe('#ff0000')
  input.value = '#00ff00'
  input.dispatchEvent(new Event('change'))
  await vi.advanceTimersByTimeAsync(10)
  const method = 'textDocument/colorPresentation'
  expect(server.last(method).range).toEqual(box(0, 4, 8).range)
  server.answer(method, [{ label: '#0f0' }])
  await vi.advanceTimersByTimeAsync(10)
  expect(model.text.toString()).toBe('one #0f0 two')
  expect(view.model.text.toString()).toBe('one #0f0 two')
  again.dispose()
  other.dispose()
  close()
})

it('offers no other color for one that an edit has changed', async () => {
  const text = '{"color":"#abcdef","x":1}'
  const { server, model, view } = await open(text, { colorProvider: true })
  const from = text.indexOf('"#')
  server.answer(BOXES, [box(0, from, from + 9)])
  await vi.advanceTimersByTimeAsync(100)
  const pick = () => {
    view.flush()
    const [label] = view.rows.all[0]!.labels
    label!.onClick!(from)
    const input = document.querySelector('input[type=color]')
    input?.remove()
    return !!input
  }
  expect(pick()).toBe(true)
  model.edit({ changes: [{ from: from + 5, to: from + 8, insert: model.text.create('') }] })
  expect(pick()).toBe(false)
  model.undo()
  expect(pick()).toBe(true)
})

it('keeps the colors of one view when another one has too many', async () => {
  const { client, server, model, view } = await open('a\n'.repeat(12_000), {
    semanticTokensProvider: { legend: { tokenTypes: ['keyword'], tokenModifiers: [] }, range: true }
  })
  const { colors } = client.documents.get(URI)!
  const starts = Int32Array.from({ length: 11_000 }, (_, index) => index * 2)
  colors.set(
    starts,
    starts.map(from => from + 1),
    starts.map(() => 1)
  )
  const other = new EditorView(document.body, new EditorModel(model.document))
  const features = client.attach(other, URI, 'plaintext', { openLocations: vi.fn() })
  await vi.advanceTimersByTimeAsync(1000)
  server.answer(COLORS, { data: [0, 0, 1, 0, 0] })
  await vi.advanceTimersByTimeAsync(10)
  expect(colors.length).toBeGreaterThan(10_000)
  // Alone, it only keeps what is on the screen.
  features.dispose()
  other.dispose()
  view.reveal(20_000)
  await vi.advanceTimersByTimeAsync(1000)
  server.answer(COLORS, { data: [0, 0, 1, 0, 0] })
  await vi.advanceTimersByTimeAsync(10)
  expect(colors.length).toBe(1)
})

/** Names in the text, as a server would send them. */
function namesOf(text: string) {
  const data: number[] = []
  let before = 0
  for (const { index, 0: name } of text.matchAll(/[\w$\x80-\uffff]+/g)) {
    data.push(0, index - before, name.length, 0, 0)
    before = index
  }
  return data
}

it('colors what continues a name like the server will', async () => {
  let seed = 7
  const random = (below: number) => (seed = (seed * 48271) % 2147483647) % below
  const { model, view, edit, framesOf } = await open('one two_2, $three (four) élan; ', {
    semanticTokensProvider: { legend: { tokenTypes: ['number'], tokenModifiers: [] }, range: true }
  })
  const shown = () => {
    const found = new MarkBuffer()
    view.rows.colors[0]!.collect(0, model.text.length, found)
    let before = 0
    return Array.from({ length: found.length }, (_, index) => {
      const from = found.from[index]!
      const mark = [0, from - before, found.to[index]! - from, 0, 0]
      before = from
      return mark
    }).flat()
  }
  const current = () => namesOf(model.text.toString())
  // It is about the text with the letter that `framesOf` types.
  const answer = () => framesOf(COLORS, { data: namesOf(model.text.toString() + 'x') })
  await answer()
  for (let round = 0; round < 300; round++) {
    const names = [...model.text.toString().matchAll(/[\w$\x80-\uffff]+/g)]
    const { index, 0: name } = names[random(names.length)]!
    const end = index + name.length
    // Typed at the end of a name or in it, typed behind it, or deleted from its end.
    const kind = random(4)
    if (kind === 0) edit(end, end, ['a', '7', '_', '$', 'é', 'more'][random(6)]!)
    else if (kind === 1 && name.length > 1) edit(index + 1, index + 1, 'b')
    else if (kind === 2) edit(end, end, [' ', ',', '"', '.'][random(4)]!)
    else if (name.length > 1) edit(end - 1, end, '')
    expect(shown()).toEqual(current())
  }
  edit(0, 0, 'x ')
  await answer()
  // Two carets, of which the second one is further on because of the first.
  const { text } = model
  const [, second] = text.toString().matchAll(/[\w$\x80-\uffff]+/g)
  const at = [1, second!.index + second![0].length]
  model.edit({ changes: at.map(from => ({ from, to: from, insert: text.create('yz') })) })
  expect(shown()).toEqual(current())
})

it('draws again only if other lines can be folded', async () => {
  const { view, edit, framesOf } = await open('a {\nb\n}\nc\nd', { foldingRangeProvider: true })
  const isHovered = vi.spyOn(view.canvas, 'matches').mockReturnValue(true)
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
  // Nobody sees them without the pointer, and they are there as soon as it comes.
  isHovered.mockReturnValue(false)
  expect(await framesOf(FOLDS, [{ startLine: 1, endLine: 2 }])).toBe(0)
  const arrows = () => view.canvas.textContent.split('⌄').length - 1
  expect(arrows()).toBe(0)
  view.canvas.dispatchEvent(new MouseEvent('pointermove', { clientX: 1, clientY: 1 }))
  view.flush()
  expect(arrows()).toBe(1)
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
