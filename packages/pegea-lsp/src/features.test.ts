// @vitest-environment jsdom
import {
  EditorDocument,
  EditorModel,
  EditorView,
  mainRange,
  mapPosition,
  MarkBuffer,
  type MarkSet,
  plainText,
  singleSelection,
  typeText
} from '@salplabs/pegea'
import { json } from '@salplabs/pegea/languages'
import type {
  CompletionItem,
  CompletionList,
  ServerCapabilities
} from 'vscode-languageserver-protocol'
import { afterEach, beforeAll, beforeEach, expect, it, onTestFinished, vi } from 'vite-plus/test'
import cases from '../../../crates/json/src/fuzzy_cases.json'
import { LanguageClient, type AttachOptions, type LanguageHost } from '.'
import { matchOffsets, matchScore } from './matching'
import { Popup } from './popup'
import { TestServer } from './testServer'

beforeAll(() => {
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
  Object.defineProperty(HTMLElement.prototype, 'clientWidth', { get: () => 800 })
  Object.defineProperty(HTMLElement.prototype, 'clientHeight', { get: () => 400 })
})
beforeEach(() => void vi.useFakeTimers())
afterEach(() => {
  vi.useRealTimers()
  document.body.replaceChildren()
})

const URI = 'file:///a.json'
const CAPABILITIES: ServerCapabilities = {
  completionProvider: {},
  semanticTokensProvider: {
    legend: { tokenTypes: ['keyword', 'odd'], tokenModifiers: [] },
    range: true
  },
  signatureHelpProvider: { triggerCharacters: ['('] },
  hoverProvider: true,
  inlayHintProvider: true
}

interface OpenOptions extends Partial<AttachOptions> {
  languageId?: string
  caret?: number
  capabilities?: ServerCapabilities
}

async function open(
  text: string,
  { languageId = 'json', caret = text.length, capabilities, ...options }: OpenOptions = {}
) {
  const host: LanguageHost = {
    openFile: vi.fn(),
    openPage: vi.fn(),
    openLink: vi.fn()
  }
  const client = new LanguageClient({ rootUri: null }, host)
  const server = new TestServer(true, { ...CAPABILITIES, ...capabilities })
  await client.connect(server)
  const model = new EditorModel(new EditorDocument(text, languageId === 'json' ? json : plainText))
  const view = new EditorView(document.body, model)
  model.select(singleSelection(caret))
  const features = client.attach(view, URI, languageId, {
    openLocations: vi.fn(),
    ...options
  })
  const type = (typed: string) => {
    for (const character of typed) {
      if (!view.textHandlers.some(handle => handle(character))) typeText(model, character)
      view.onTyped!(character)
    }
  }
  const press = (key: string, options: KeyboardEventInit = {}) =>
    view.keyHandlers.some(handle => handle(new KeyboardEvent('keydown', { key, ...options })))
  const answer = async (items: CompletionItem[], list: Partial<CompletionList> = {}) => {
    server.answer('textDocument/completion', { isIncomplete: false, items, ...list })
    await vi.advanceTimersByTimeAsync(20)
  }
  const shown = () =>
    features.completion.isShown
      ? [...document.querySelectorAll<HTMLElement>('.pegea-list-row')]
          .filter(row => !row.hidden)
          .toSorted((a, b) => rowOf(a) - rowOf(b))
          .map(row => row.querySelector('.pegea-list-label')!.textContent)
      : null
  const requests = () => server.methods().filter(name => name === 'textDocument/completion').length
  return { client, server, model, view, features, host, type, press, answer, shown, requests }
}
const rowOf = (row: HTMLElement) => parseInt(row.style.transform.slice('translateY('.length))

it('asks once per word and filters the answer while typing goes on', async () => {
  const { type, answer, shown, requests, press, model } = await open('{ "": 1 }', { caret: 3 })
  type('a')
  type('d')
  await answer([
    { label: 'minecraft:addrider' },
    { label: 'minecraft:ride' },
    { label: 'admire' },
    { label: 'minecraft:blade' }
  ])
  expect(shown()).toEqual(['admire', 'minecraft:addrider', 'minecraft:blade'])
  type('d')
  expect(shown()).toEqual(['minecraft:addrider'])
  expect(requests()).toBe(1)
  expect(press('Enter')).toBe(true)
  expect(model.text.toString()).toBe('{ "minecraft:addrider": 1 }')
  expect(shown()).toBeNull()
})

it('accepts a shared JSON edit range and snippet format after more typing', async () => {
  const { type, answer, press, model, requests } = await open('{ "" }', { caret: 3 })
  type('f')
  await answer(
    [
      {
        label: 'format_version',
        textEditText: '"format_version": ${1:1}${0}',
        command: { title: 'Suggest', command: 'editor.action.triggerSuggest' }
      }
    ],
    {
      itemDefaults: {
        editRange: { start: { line: 0, character: 2 }, end: { line: 0, character: 5 } },
        insertTextFormat: 2
      }
    }
  )
  type('o')
  expect(requests()).toBe(1)
  expect(press('Enter')).toBe(true)
  expect(model.text.toString()).toBe('{ "format_version": 1 }')
  expect(requests()).toBe(2)
  typeText(model, '2')
  expect(model.text.toString()).toBe('{ "format_version": 2 }')
})

it('replaces the range of an item where it is now, along with its other edits', async () => {
  const { type, answer, press, model } = await open('import a\nfo', { languageId: 'javascript' })
  type('o')
  const line = { line: 1, character: 0 }
  const item: CompletionItem = {
    label: 'foobar',
    textEdit: { range: { start: line, end: { line: 1, character: 3 } }, newText: 'foobar' },
    additionalTextEdits: [
      {
        range: { start: { line: 0, character: 8 }, end: { line: 0, character: 8 } },
        newText: ', foobar'
      }
    ]
  }
  type('b')
  await answer([item])
  press('Tab')
  expect(model.text.toString()).toBe('import a, foobar\nfoobar')
  expect(mainRange(model.selection).head).toBe(model.text.length)
  model.undo()
  expect(model.text.toString()).toBe('import a\nfoob')
})

it('puts the caret behind the text if another edit is right in front of it', async () => {
  const { type, answer, press, model } = await open('', { languageId: 'javascript' })
  type('f')
  const start = { line: 0, character: 0 }
  await answer([
    {
      label: 'foo',
      additionalTextEdits: [{ range: { start, end: start }, newText: 'import foo\n' }]
    }
  ])
  press('Tab')
  expect(model.text.toString()).toBe('import foo\nfoo')
  expect(mainRange(model.selection).head).toBe(model.text.length)
})

it('completes at every caret, and goes through the stops of all', async () => {
  const { type, answer, press, model } = await open('a\n\tb\n', { languageId: 'javascript' })
  const carets = [1, 4, 5].map(head => ({ anchor: head, head }))
  model.select({ ranges: carets, main: 2 })
  type('fo')
  await answer([{ label: 'foo', insertText: 'foo($1);\n', insertTextFormat: 2 }])
  press('Tab')
  typeText(model, 'x')
  expect(model.text.toString()).toBe('afoo(x);\n\n\tbfoo(x);\n\t\nfoo(x);\n')
  press('Tab')
  expect(model.selection.ranges.map(({ head }) => head)).toEqual([9, 21, 30])
})

it('asks again for incomplete lists and for characters that start something', async () => {
  const { type, answer, requests, server, shown } = await open('{ "" }', { caret: 3 })
  type('a')
  await answer([{ label: 'ab' }], { isIncomplete: true })
  type('b')
  expect(requests()).toBe(2)
  expect(server.last('textDocument/completion').context.triggerKind).toBe(3)
  expect(shown()).toEqual(['ab'])
  await answer([{ label: 'ab' }])
  type('/')
  expect(server.last('textDocument/completion').context).toEqual({
    triggerKind: 2,
    triggerCharacter: '/'
  })
})

it.each([
  ['left things out', [{ label: 'minecraft:a' }], true],
  ['has nothing that matches', [{ label: 'minecraft:a' }], false],
  ['is empty', [], false]
])('asks again when an answer comes late and %s', async (_, items, isIncomplete) => {
  const { type, answer, requests, server, shown } = await open('{ "event":  }', { caret: 11 })
  type('"seal')
  expect(requests()).toBe(1)
  await answer(items, { isIncomplete })
  expect(requests()).toBe(2)
  expect(server.last('textDocument/completion').position.character).toBe(16)
  await answer([{ label: 'blightbound:seal_wound' }])
  expect(shown()).toEqual(['blightbound:seal_wound'])
  expect(requests()).toBe(2)
})

it('asks again when nothing in a list matches any more, and keeps it for deleting', async () => {
  const { type, answer, requests, shown, model } = await open('{ "event":  }', { caret: 11 })
  type('"')
  await answer([])
  type('s')
  await answer([{ label: 'seek_shelter' }])
  type('e')
  expect(requests()).toBe(2)
  type('a')
  expect(shown()).toBeNull()
  expect(requests()).toBe(3)
  await answer([])
  const { head } = mainRange(model.selection)
  model.edit({ changes: [{ from: head - 1, to: head, insert: model.text.create('') }] })
  expect(shown()).toEqual(['seek_shelter'])
  type('a')
  await answer([{ label: 'blightbound:seal_wound' }])
  expect(shown()).toEqual(['blightbound:seal_wound'])
})

it('asks again when more is deleted than was typed since the list was made', async () => {
  const { type, answer, requests, shown, model } = await open('{\n  \n}', { caret: 4 })
  const deleteLast = () => {
    const { head } = mainRange(model.selection)
    model.edit({ changes: [{ from: head - 1, to: head, insert: model.text.create('') }] })
  }
  type('a')
  await answer([{ label: 'animations' }, { label: 'spawn_category' }])
  type('nim')
  for (let count = 0; count < 3; count++) deleteLast()
  expect(shown()).toEqual(['animations', 'spawn_category'])
  expect(requests()).toBe(1)
  deleteLast()
  expect(requests()).toBe(2)
  // What was there stays until the answer comes, so nothing flickers.
  expect(shown()).toEqual(['animations', 'spawn_category'])
  await answer([{ label: 'animations' }, { label: 'properties' }, { label: 'spawn_category' }])
  expect(shown()).toEqual(['animations', 'properties', 'spawn_category'])
  expect(requests()).toBe(2)
})

it('asks about the text that the server has, also right after a deletion', async () => {
  const { type, answer, server, model, press } = await open('{"":1}', { caret: 2 })
  const edit = (line: number, character: number) => ({
    label: 'format_version',
    textEdit: {
      newText: '"format_version"',
      range: { start: { line: 0, character: 1 }, end: { line, character } }
    }
  })
  type('f')
  await answer([edit(0, 4)])
  model.edit({ changes: [{ from: 2, to: 3, insert: model.text.create('') }] })
  const sent = server.methods().filter(name => !name.startsWith('$/'))
  expect(sent.slice(-2)).toEqual(['textDocument/didChange', 'textDocument/completion'])
  expect(server.texts.get(URI)).toBe('{"":1}')
  await answer([edit(0, 3)])
  press('Enter')
  expect(model.text.toString()).toBe('{"format_version":1}')
})

it('narrows a complete list of names behind their namespace without asking', async () => {
  const { type, answer, requests, shown, press, model } = await open('{ "": 1 }', { caret: 3 })
  type('m')
  await answer([{ label: 'minecraft:pig' }, { label: 'minecraft:cow' }, { label: 'my:a/b' }])
  type('inecraft:')
  expect(requests()).toBe(1)
  expect(shown()).toEqual(['minecraft:cow', 'minecraft:pig'])
  type('p')
  press('Enter')
  expect(model.text.toString()).toBe('{ "minecraft:pig": 1 }')
  expect(requests()).toBe(1)
})

it('asks again when something else in the object changes, and not for the word', async () => {
  const { type, answer, requests, shown, model } = await open('{ "": 1, "cow": 2 }', { caret: 3 })
  type('c')
  await answer([{ label: 'cat' }, { label: 'cap' }])
  type('a')
  expect(requests()).toBe(1)
  // Someone else renames the other member.
  const at = model.text.toString().indexOf('cow')
  model.edit({ changes: [{ from: at, to: at + 3, insert: model.text.create('cat') }] })
  expect(requests()).toBe(2)
  expect(shown()).toEqual(['cap', 'cat'])
  await answer([{ label: 'cap' }, { label: 'cow' }])
  expect(shown()).toEqual(['cap'])
  type('p')
  expect(requests()).toBe(2)
})

it.each([
  ['the list is incomplete', 'm', 'inecraft:', { isIncomplete: true }, '{ "" }'],
  ['no name goes on like that', 'p', ':', {}, '{ "" }'],
  ['the names are not of a whole string', 'm', 'inecraft:', {}, '{ x }']
])('asks at a namespace if %s', async (_, first, rest, list, text) => {
  const { type, answer, server } = await open(text, { caret: 3 })
  type(first)
  await answer([{ label: 'minecraft:pig' }], list)
  type(rest)
  expect(server.last('textDocument/completion').context.triggerCharacter).toBe(':')
})

it('asks once for a word that the server knows nothing for', async () => {
  const { type, answer, requests, model } = await open('{ "" }', { caret: 3 })
  type('m')
  await answer([])
  type('y')
  type('cow')
  expect(requests()).toBe(1)
  // Another word, a changed one and one that starts a list can have something.
  type(' p')
  expect(requests()).toBe(2)
  await answer([])
  type('i')
  expect(requests()).toBe(2)
  const { head } = mainRange(model.selection)
  model.edit({ changes: [{ from: head - 1, to: head, insert: model.text.create('') }] })
  type('i')
  expect(requests()).toBe(3)
  type('g')
  await answer([])
  expect(requests()).toBe(3)
  type('s')
  expect(requests()).toBe(3)
  type('/')
  expect(requests()).toBe(4)
})

it.each([
  ['before it', 0],
  ['there', 1],
  ['behind a letter', 2]
])('asks again on the next line if a word got an empty answer %s', async (_, at) => {
  const { type, answer, model, requests } = await open('', { languageId: 'mcfunction' })
  const steps = [() => type('zz'), () => typeText(model, '\n'), () => type('s')]
  for (const [index, step] of steps.entries()) {
    step()
    if (index === at) await answer([])
  }
  expect(requests()).toBe(2)
})

it('takes an empty answer at the end of the text', async () => {
  const { type, answer, features, requests } = await open('', { languageId: 'mcfunction' })
  features.completion.open()
  await answer([])
  type('s')
  expect(requests()).toBe(2)
})

it('asks again for a word if a request failed, or if an extension decides', async () => {
  const { type, server, requests } = await open('{ "" }', { caret: 3 })
  type('m')
  server.fail('textDocument/completion', -32801)
  await vi.advanceTimersByTimeAsync(0)
  type('y')
  expect(requests()).toBe(2)
  const other = await open('', { languageId: 'own' })
  other.type('m')
  await other.answer([])
  other.type('y')
  expect(other.requests()).toBe(2)
})

it('makes only the items of a shared list that someone looks at', async () => {
  const { type, server, press, model, shown } = await open('{ "" }', { caret: 3 })
  type('a')
  const range = { start: { line: 0, character: 2 }, end: { line: 0, character: 5 } }
  const shape = { label: '', textEdit: { range, newText: '' }, insertTextFormat: 2 as const }
  const labels = Array.from({ length: 5000 }, (_, index) => `a${index}`)
  const at = vi.fn((index: number) => ({
    ...shape,
    label: labels[index]!,
    textEdit: { range, newText: `"${labels[index]}": $1` },
    data: index
  }))
  const items = { length: 5000, labels, isSorted: true, shapeAt: () => shape, at }
  server.answer('textDocument/completion', { isIncomplete: false, items })
  await vi.advanceTimersByTimeAsync(20)
  expect(shown()).toHaveLength(12)
  expect(at.mock.calls.length).toBeLessThan(30)
  await vi.advanceTimersByTimeAsync(100)
  expect(server.last('completionItem/resolve').data).toBe(0)
  type('4999')
  expect(shown()).toEqual(['a4999'])
  press('Enter')
  expect(model.text.toString()).toBe('{ "a4999":  }')
})

it('goes on through names with more than a word, and closes behind them', async () => {
  const text = '# salp-ignore '
  const { type, answer, shown, press, model } = await open(text, { languageId: 'yaml' })
  const start = { line: 0, character: text.length }
  const items = (character: number) =>
    ['std/molang/unknown-query', 'std/lang/bom'].map(label => ({
      label,
      textEdit: { range: { start, end: { line: 0, character } }, newText: label }
    }))
  type('s')
  await answer(items(text.length + 1))
  type('td/molang/unknown-')
  expect(shown()).toEqual(['std/molang/unknown-query'])
  press('Escape')
  type('q')
  await answer(items(text.length + 20))
  expect(shown()).toEqual(['std/molang/unknown-query'])
  type(' ')
  expect(shown()).toBeNull()
  type('b')
  await answer([{ label: 'because' }])
  press('Enter')
  expect(model.text.toString()).toBe('# salp-ignore std/molang/unknown-q because')
})

it('keeps a list for a part of the words of a name', async () => {
  const { type, answer, shown } = await open('# salp-ignore ', { languageId: 'yaml' })
  type('s')
  await answer([{ label: 'std/molang/unknown-query' }, { label: 'std/lang/bom' }])
  type('td/unk')
  expect(shown()).toEqual(['std/molang/unknown-query'])
})

it('closes the menu when the caret goes elsewhere, and at Escape', async () => {
  const { type, answer, shown, press, model, requests } = await open('{ "" }', { caret: 3 })
  type('a')
  await answer([{ label: 'ab' }])
  model.select(singleSelection(0))
  expect(shown()).toBeNull()
  model.select(singleSelection(4))
  type('b')
  await answer([{ label: 'ab' }])
  expect(shown()).toEqual(['ab'])
  expect(press('Escape')).toBe(true)
  expect(shown()).toBeNull()
  expect(press('Escape')).toBe(false)
  expect(press(' ', { ctrlKey: true })).toBe(true)
  expect(requests()).toBe(3)
})

it('only has elements for the visible items of a long list', async () => {
  const { type, answer, press, shown } = await open('{ "" }', { caret: 3 })
  type('a')
  await answer(
    Array.from({ length: 5000 }, (_, index) => ({ label: `a${index}`, sortText: `${1e6 + index}` }))
  )
  expect(document.querySelectorAll('.pegea-list-row')).toHaveLength(12)
  press('ArrowUp')
  expect(shown()!.at(-1)).toBe('a4999')
})

it('leads through snippets inside of snippets', async () => {
  const { features, model, press } = await open('  x', { languageId: 'javascript' })
  features.snippets.insert([{ from: 2, to: 3 }], 'if ($1) {\n\t$2\n}$0')
  expect(model.text.toString()).toBe('  if () {\n    \n  }')
  const at = () => mainRange(model.selection).head
  expect(at()).toBe(6)
  features.snippets.insert([{ from: 6, to: 6 }], 'call(${1:a}, ${2:b})')
  expect(model.selection).toEqual(singleSelection(11, 12))
  expect(press('Tab')).toBe(true)
  expect(model.selection).toEqual(singleSelection(14, 15))
  press('Tab', { shiftKey: true })
  typeText(model, 'long')
  press('Tab')
  expect(model.selection).toEqual(singleSelection(17, 18))
  press('Tab')
  expect(at()).toBe(19)
  press('Tab')
  expect(at()).toBe(model.text.toString().indexOf('\n  }'))
  press('Tab')
  expect(at()).toBe(model.text.length)
  expect(press('Tab')).toBe(false)
})

it('puts problems where they are now, and gives them back to the server there', async () => {
  const { client, server, model, features } = await open('one two', { languageId: 'javascript' })
  const place = (from: number, to: number) => ({
    start: { line: 0, character: from },
    end: { line: 0, character: to }
  })
  const listener = vi.fn()
  client.diagnostics.subscribe(listener)
  const insert = (at: number, text: string) =>
    model.edit({ changes: [{ from: at, to: at, insert: model.text.create(text) }] })
  insert(0, 'a ')
  await vi.advanceTimersByTimeAsync(1)
  insert(0, 'b ')
  const diagnostics = [
    { range: place(6, 9), message: 'two' },
    { range: place(2, 5), message: 'one', severity: 2 }
  ]
  server.notify('textDocument/publishDiagnostics', { uri: URI, version: 1, diagnostics })
  const problems = client.diagnostics.of(features.file)
  expect(
    problems.at(0, 100).map(({ from, to, diagnostic }) => [from, to, diagnostic.message])
  ).toEqual([
    [4, 7, 'one'],
    [8, 11, 'two']
  ])
  expect(problems.next(4, 1)!.from).toBe(8)
  expect(problems.next(8, 1)!.from).toBe(4)
  insert(0, 'c ')
  expect(problems.forServer(6, 6)[0]!.range).toEqual(place(6, 9))
  expect(listener).toHaveBeenCalledWith(URI, diagnostics)
})

it('releases diagnostics on disconnect and on an empty report after edits removed the marks', async () => {
  const { client, server, features, model } = await open('abc')
  const problems = client.diagnostics.of(features.file)
  const { marks } = problems
  const listener = vi.fn()
  client.diagnostics.subscribe(listener)
  const range = { start: { line: 0, character: 1 }, end: { line: 0, character: 2 } }
  const method = 'textDocument/publishDiagnostics'
  const report = { uri: URI, version: 0, diagnostics: [{ range, message: 'old' }] }
  server.notify(method, report)
  expect(marks.length).toBe(1)
  const duringClear = vi.fn(() => problems.next(0, 1)?.diagnostic.message)
  marks.listeners.push(duringClear)
  client.disconnect()
  marks.listeners.pop()
  expect(duringClear).toHaveReturnedWith('old')
  expect(marks.length).toBe(0)
  // Queries alone cannot detect diagnostic objects retained without marks.
  expect(problems).toMatchObject({ items: [] })
  server.notify(method, report)
  expect(listener).toHaveBeenCalledTimes(1)

  const next = new TestServer()
  await client.connect(next)
  next.notify(method, { ...report, diagnostics: [{ range, message: 'new' }] })
  expect(problems.next(0, 1)?.diagnostic.message).toBe('new')
  model.edit({ changes: [{ from: 0, to: 3, insert: model.text.create('') }] })
  client.documents.flush()
  expect(marks.length).toBe(0)
  const version = marks.version
  next.notify(method, { uri: URI, version: 1, diagnostics: [] })
  expect(problems).toMatchObject({ items: [] })
  expect(marks.version).toBe(version)
  expect(listener).toHaveBeenCalledTimes(3)
  expect(listener).toHaveBeenLastCalledWith(URI, [])
})

it('colors what is visible, and moves the colors until there are new ones', async () => {
  const { server, model, view, features } = await open('one\n'.repeat(1000), {
    languageId: 'javascript',
    caret: 0
  })
  await vi.advanceTimersByTimeAsync(50)
  const asked = server.last('textDocument/semanticTokens/range').range
  expect(asked.start.line).toBe(0)
  expect(asked.end.line).toBeLessThan(120)
  server.answer('textDocument/semanticTokens/range', { data: [0, 0, 3, 0, 0, 1, 0, 3, 0, 0] })
  await vi.advanceTimersByTimeAsync(20)
  const colors = (
    features as unknown as { colors: { colors: { length: number; collect: Function } } }
  ).colors.colors
  expect(colors.length).toBe(2)
  model.edit({ changes: [{ from: 0, to: 0, insert: model.text.create('// \n') }] })
  const found = new MarkBuffer()
  colors.collect(0, 100, found)
  expect([...found.from.subarray(0, 2)]).toEqual([4, 8])
  await vi.advanceTimersByTimeAsync(200)
  expect(server.methods().filter(name => name.includes('semanticTokens'))).toHaveLength(2)
  view.dispose()
})

it('asks once more for colors that it got no answer for', async () => {
  const { server, view } = await open('one', { languageId: 'javascript' })
  const method = 'textDocument/semanticTokens/range'
  const requests = () => server.methods().filter(name => name === method).length
  await vi.advanceTimersByTimeAsync(50)
  server.fail(method, -32800)
  await vi.advanceTimersByTimeAsync(200)
  expect(requests()).toBe(2)
  server.fail(method, -32800)
  await vi.advanceTimersByTimeAsync(1000)
  expect(requests()).toBe(2)
  view.dispose()
})

it('keeps labels when a request fails, and removes them when there are none', async () => {
  const { server, view, model } = await open('one', { languageId: 'javascript' })
  const method = 'textDocument/inlayHint'
  const labels = () => !!view.dom.querySelector('[data-label]')
  const edit = async () => {
    typeText(model, 'x')
    await vi.advanceTimersByTimeAsync(1000)
  }
  await vi.advanceTimersByTimeAsync(1000)
  server.answer(method, [{ position: { line: 0, character: 3 }, label: 'hint' }])
  await vi.advanceTimersByTimeAsync(50)
  expect(labels()).toBe(true)
  await edit()
  server.fail(method, -32800)
  await vi.advanceTimersByTimeAsync(50)
  expect(labels()).toBe(true)
  await edit()
  server.answer(method, null)
  await vi.advanceTimersByTimeAsync(50)
  expect(labels()).toBe(false)
})

it('underlines links while the command key is held, and not without the focus', async () => {
  const { server, view } = await open('one', { capabilities: { documentLinkProvider: {} } })
  // The field that has the focus while a surface draws. Its events only bubble up.
  const field = view.content.appendChild(document.createElement('textarea'))
  const shown = () => {
    view.flush()
    return view.canvas.querySelectorAll('.pegea-box[style*="link"]').length
  }
  await vi.advanceTimersByTimeAsync(1000)
  const method = 'textDocument/documentLink'
  const count = () => server.methods().filter(name => name === method).length
  expect(count()).toBe(0)
  field.focus()
  const hold = () =>
    view.content.dispatchEvent(new KeyboardEvent('keydown', { ctrlKey: true, metaKey: true }))
  hold()
  const range = { start: { line: 0, character: 0 }, end: { line: 0, character: 3 } }
  server.answer(method, [{ range, target: 'file:///b.json' }])
  await vi.advanceTimersByTimeAsync(50)
  expect(shown()).toBe(1)
  hold()
  expect(count()).toBe(1)
  field.blur()
  expect(shown()).toBe(0)
})

it('underlines a name with a definition under the pointer while the command key is held', async () => {
  const { server, view, model } = await open('see minecraft:a/b or here', {
    capabilities: { definitionProvider: true }
  })
  await vi.advanceTimersByTimeAsync(1000)
  let position = 16
  vi.spyOn(view, 'positionAt').mockImplementation(() => position)
  vi.spyOn(view, 'gutterPartAt').mockReturnValue(undefined)
  const method = 'textDocument/definition'
  const count = () => server.methods().filter(name => name === method).length
  const held = { ctrlKey: true, metaKey: true, bubbles: true }
  const move = async (to: number, options = held) => {
    position = to
    view.content.dispatchEvent(new MouseEvent('pointermove', options as MouseEventInit))
    await vi.advanceTimersByTimeAsync(50)
  }
  const shown = () => {
    view.flush()
    const boxes = view.canvas.querySelectorAll('.pegea-box[style*="link"]').length
    return [boxes, view.content.style.cursor]
  }
  const at = (from: number, to: number) => ({
    start: { line: 0, character: from },
    end: { line: 0, character: to }
  })
  await move(16, { ...held, ctrlKey: false, metaKey: false })
  expect(count()).toBe(0)
  // The key is pressed while the pointer rests.
  view.content.dispatchEvent(new KeyboardEvent('keydown', held))
  await vi.advanceTimersByTimeAsync(50)
  server.answer(method, [{ uri: 'file:///b.json', range: at(0, 1) }])
  await vi.advanceTimersByTimeAsync(0)
  expect(shown()).toEqual([1, 'pointer'])
  // All of the identifier is one name.
  await move(5)
  expect(count()).toBe(1)
  expect(shown()).toEqual([1, 'pointer'])
  view.content.dispatchEvent(new KeyboardEvent('keyup'))
  expect(shown()).toEqual([0, ''])

  // The definition itself, and a name without any.
  await move(23)
  server.answer(method, [{ uri: URI, range: at(21, 25) }])
  await move(24)
  expect(count()).toBe(2)
  expect(shown()).toEqual([0, ''])

  // The server knows better how long a name is.
  await move(5)
  const link = { targetUri: URI, targetRange: at(21, 25), targetSelectionRange: at(21, 25) }
  server.answer(method, [{ ...link, originSelectionRange: at(4, 13) }])
  await move(6)
  expect(shown()).toEqual([1, 'pointer'])
  await move(16)
  expect(count()).toBe(4)
  expect(shown()).toEqual([0, ''])
  server.answer(method, [link])
  await vi.advanceTimersByTimeAsync(0)
  expect(shown()).toEqual([1, 'pointer'])
  model.edit({ changes: [{ from: 0, to: 0, insert: model.text.create('x') }] })
  expect(shown()).toEqual([0, ''])
})

it('knows the links for a click whose key was pressed elsewhere, and asks again after a failure', async () => {
  const { host, server, view } = await open('one', { capabilities: { documentLinkProvider: {} } })
  const method = 'textDocument/documentLink'
  const count = () => server.methods().filter(name => name === method).length
  const held = { ctrlKey: true, metaKey: true, bubbles: true, cancelable: true }
  view.content.dispatchEvent(new KeyboardEvent('keydown', held))
  server.fail(method, -32800)
  await vi.advanceTimersByTimeAsync(0)
  view.content.dispatchEvent(new KeyboardEvent('keydown', held))
  expect(count()).toBe(1)
  view.content.dispatchEvent(new KeyboardEvent('keyup'))
  vi.spyOn(view, 'positionAt').mockReturnValue(1)
  vi.spyOn(view, 'gutterPartAt').mockReturnValue(undefined)
  view.canvas.dispatchEvent(new MouseEvent('mousedown', held))
  expect(count()).toBe(2)
  const range = { start: { line: 0, character: 0 }, end: { line: 0, character: 3 } }
  server.answer(method, [{ range, target: 'file:///b.json' }])
  await vi.advanceTimersByTimeAsync(0)
  expect(host.openLink).toHaveBeenCalledWith('file:///b.json')
})

it('releases everything with the editor', async () => {
  const { features, server, view, model } = await open('{}')
  features.dispose()
  view.dispose()
  expect(server.methods().at(-1)).toBe('textDocument/didClose')
  const { length } = server.sent
  model.edit({ changes: [{ from: 0, to: 1, insert: model.text.create('') }] })
  await vi.runAllTimersAsync()
  expect(server.sent).toHaveLength(length)
  expect(document.querySelector('.pegea-popup')).toBeNull()
})

it('marks the characters of a name that were typed', () => {
  expect(matchOffsets('minecraft:addrider', 'add')).toEqual([10, 11, 12])
  expect(matchOffsets('getBlockState', 'gbs')).toEqual([0, 3, 8])
  expect(matchOffsets('getBlockState', 'xyz')).toEqual([])
  expect(matchOffsets('format_version', 'fvr')).toEqual([0, 7, 9])
  expect(matchOffsets('on_interact', 'c')).toEqual([9])
})

it('finds and orders names like the server', () => {
  const score = (name: string, typed: string) =>
    matchScore(name, name.toLowerCase(), typed, typed.toLowerCase())
  for (const { typed, found, missed } of cases) {
    const scores = found.map(name => score(name, typed))
    expect(Math.min(...scores), typed).toBeGreaterThanOrEqual(0)
    expect(scores, typed).toEqual([...new Set(scores)].sort((a, b) => b - a))
    for (const name of missed) expect(score(name, typed), `${typed} ${name}`).toBe(-1)
    // Typing on only narrows a list.
    for (const name of found) expect(score(name, typed.slice(0, -1))).toBeGreaterThanOrEqual(0)
  }
})

it('changes only the white space that a formatter changed', async () => {
  const { features, view, model, server } = await open('{"a":1,"b":[2]}', { caret: 8 })
  const start = { line: 0, character: 0 }
  const format = async (newText: string, end: number) => {
    const isDone = features.commands.format(view, false)
    const range = { start, end: { line: 0, character: end } }
    server.answer('textDocument/formatting', [{ range, newText }])
    return isDone
  }
  const problems = vi.fn()
  model.document.subscribe(({ changes }) => problems(changes.length))
  expect(await format('{\n  "a": 1,\n  "b": [2]\n}\n', 15)).toBe(true)
  expect(model.text.toString()).toBe('{\n  "a": 1,\n  "b": [2]\n}\n')
  expect(problems).toHaveBeenLastCalledWith(6)
  // Still before the `b`.
  expect(mainRange(model.selection).head).toBe(model.text.toString().indexOf('b"'))
  model.undo()
  expect(model.text.toString()).toBe('{"a":1,"b":[2]}')
})

it('keeps carets and marks apart when a formatter changes quotes and semicolons', async () => {
  const before =
    "import { a } from 'b'\nfunction f() {\n    a('é', .5)\n    return [a,\n    'x']\n}\n"
  const after = 'import { a } from "b";\nfunction f() {\n\ta("é", 0.5);\n\treturn [a, "x"];\n}\n'
  const { features, model, server, view } = await open(before, {
    languageId: 'typescript',
    caret: before.indexOf('turn')
  })
  const marks = ['function', '    a(', '    return'].map(text => before.indexOf(text))
  let moved = marks
  model.document.subscribe(({ changes }) => {
    moved = marks.map(position => mapPosition(position, changes, 1))
  })
  const isDone = features.commands.format(view, false)
  const range = { start: { line: 0, character: 0 }, end: { line: 6, character: 0 } }
  server.answer('textDocument/formatting', [{ range, newText: after }])
  expect(await isDone).toBe(true)
  expect(model.text.toString()).toBe(after)
  expect(mainRange(model.selection).head).toBe(after.indexOf('turn'))
  expect(moved.map(position => model.text.lineAt(position))).toEqual([1, 2, 3])
  model.undo()
  expect(model.text.toString()).toBe(before)
})

it.each(['.', '"', "'", '/', '@'])('opens suggestions behind %s in scripts', async character => {
  const { type, requests } = await open('', { languageId: 'typescript' })
  type(character)
  expect(requests()).toBe(1)
})

it('puts what the application knows around what the server says', async () => {
  const note = document.createElement('b')
  note.textContent = 'Now: 3'
  const media = document.createElement('img')
  const { features, server } = await open('{ "a": 1 }', {
    sections: () => [{ from: 2, to: 5, element: note, media, markdown: 'Not needed' }]
  })
  const range = { start: { line: 0, character: 2 }, end: { line: 0, character: 5 } }
  server.notify('textDocument/publishDiagnostics', {
    uri: URI,
    diagnostics: [{ range, message: 'Wrong' }]
  })
  const isShown = features.hover.showAt(3)
  server.answer('textDocument/hover', { contents: '### Name\n\nWhat it is', range })
  await isShown
  const popup = document.querySelector('.pegea-hover')!
  expect([...popup.children].map(part => part.textContent!.trim())).toEqual([
    'Now: 3',
    expect.stringContaining('Wrong'),
    expect.stringContaining('What it is')
  ])
  expect(popup.querySelector('h3')!.nextElementSibling).toBe(media)
  expect(popup.textContent).not.toContain('Not needed')
})

it('stays at the pointer if the server names another place', async () => {
  const { features, server } = await open('{ "a": 1, "b": 2 }')
  const range = { start: { line: 0, character: 2 }, end: { line: 0, character: 5 } }
  const show = vi.spyOn(Popup.prototype, 'show')
  onTestFinished(() => show.mockRestore())
  for (const [position, from] of [
    [3, 2],
    [11, 11]
  ] as const) {
    const isShown = features.hover.showAt(position)
    server.answer('textDocument/hover', { contents: 'What it is', range })
    await isShown
    expect(show).toHaveBeenLastCalledWith(from, true)
  }
})

it('explains with the text of the application if the server says nothing', async () => {
  const { features, server } = await open('{ "a": 1 }', {
    sections: () => [{ from: 2, to: 5, markdown: 'From the app' }]
  })
  const isShown = features.hover.showAt(3)
  server.answer('textDocument/hover', null)
  await isShown
  expect(document.querySelector('.pegea-hover')!.textContent).toContain('From the app')
})

it('keeps the selected suggestion available to a screen reader when scrolled away', async () => {
  const { type, answer, press, model, view } = await open('{ "": 1 }', { caret: 3 })
  type('a')
  await answer(Array.from({ length: 30 }, (_, index) => ({ label: `a${index + 10}` })))
  const list = document.querySelector<HTMLElement>('.pegea-list')!
  const active = () => document.getElementById(view.textbox.getAttribute('aria-activedescendant')!)!
  const selected = active()
  list.scrollTop = 288
  list.dispatchEvent(new Event('scroll'))
  expect(active()).toBe(selected)
  expect(selected.querySelector('.pegea-list-label')!.textContent).toBe('a10')
  expect(selected.getAttribute('aria-selected')).toBe('true')
  expect(selected.hidden).toBe(false)
  expect(press('Enter')).toBe(true)
  expect(model.text.toString()).toBe('{ "a10": 1 }')
})

it('keeps its rows while the browser scrolls beyond the ends', async () => {
  const { type, answer, shown } = await open('{ "": 1 }', { caret: 3 })
  type('a')
  await answer(Array.from({ length: 30 }, (_, index) => ({ label: `a${index + 10}` })))
  const list = document.querySelector<HTMLElement>('.pegea-list')!
  const first = shown()!
  expect(first.length).toBeGreaterThan(10)
  // Elements of tests can be scrolled anywhere.
  Object.defineProperty(list, 'scrollTop', { value: -80, writable: true })
  list.dispatchEvent(new Event('scroll'))
  expect(shown()).toEqual(first)
  list.scrollTop = 5000
  list.dispatchEvent(new Event('scroll'))
  expect(shown()!.at(-1)).toBe('a39')
  expect(shown()!.length).toBeGreaterThan(10)
})

it('says a problem and its help once, and stays while the pointer comes to it', async () => {
  const quickFix = vi.fn()
  const { features, server, view } = await open(`{ "a": 1 }${'\n'.repeat(99)}`, {
    quickFix,
    caret: 3,
    capabilities: { codeActionProvider: true }
  })
  const range = { start: { line: 0, character: 2 }, end: { line: 0, character: 5 } }
  server.notify('textDocument/publishDiagnostics', {
    uri: URI,
    diagnostics: [
      { range, message: 'Expected `,` here.', code: 'std/json/syntax', data: { help: 'Add `,`.' } }
    ]
  })
  await vi.advanceTimersByTimeAsync(200)
  server.answer('textDocument/codeAction', [
    { title: 'Fix', kind: 'quickfix', command: { title: 'Fix', command: 'fix' } }
  ])
  await vi.advanceTimersByTimeAsync(1)
  const show = async () => {
    const isShown = features.hover.showAt(3)
    server.answer('textDocument/hover', null)
    await isShown
  }
  await show()
  const popup = document.querySelector<HTMLElement>('.pegea-hover')!
  expect([...popup.querySelectorAll('p')].map(line => line.textContent)).toEqual([
    'Expected , here.',
    'Add ,.'
  ])
  expect([...popup.querySelectorAll('code')].map(code => code.textContent)).toEqual([',', ','])
  expect(popup.querySelector('.pegea-popup-footer')!.textContent).toBe('Quick fixstd/json/syntax')

  popup.getBoundingClientRect = () => new DOMRect(0, 100, 300, 80)
  const move = (y: number, type = 'pointermove') =>
    view.canvas.dispatchEvent(new MouseEvent(type, { clientX: 700, clientY: y }))
  // A stop on the way there is fine, but the other way closes it soon.
  move(60)
  await vi.advanceTimersByTimeAsync(100)
  move(70)
  move(75, 'pointerleave')
  await vi.advanceTimersByTimeAsync(200)
  expect(popup.hidden).toBe(false)
  move(60)
  await vi.advanceTimersByTimeAsync(100)
  expect(popup.hidden).toBe(true)
  await show()
  move(75, 'pointerleave')
  await vi.advanceTimersByTimeAsync(200)
  popup.dispatchEvent(new MouseEvent('pointerenter'))
  await vi.advanceTimersByTimeAsync(1000)
  expect(popup.isConnected && !popup.hidden).toBe(true)
  popup.querySelector('button')!.click()
  expect(quickFix).toHaveBeenCalledWith(2, 5)
  expect(popup.isConnected && !popup.hidden).toBe(false)

  await show()
  expect(popup.isConnected && !popup.hidden).toBe(true)
  view.scrollToLine(50)
  view.flush()
  expect(popup.isConnected && !popup.hidden).toBe(false)
})

it('bounds translation windows, cancels obsolete scrolls and leaves swatches alone', async () => {
  const { server, view } = await open('entry\n'.repeat(5000), {
    caret: 0,
    capabilities: { colorProvider: true }
  })
  const method = 'textDocument/inlayHint'
  view.flush()
  await vi.advanceTimersByTimeAsync(60)
  expect(server.last(method).range.end.line).toBeLessThan(170)
  view.scrollToLine(1200)
  view.flush()
  await vi.advanceTimersByTimeAsync(60)
  const range = server.last(method).range
  expect(range.start.line).toBeGreaterThan(1100)
  expect(range.end.line - range.start.line).toBeLessThan(170)
  expect(server.methods().filter(m => m === 'textDocument/documentColor')).toHaveLength(1)
  expect(server.methods()).toContain('$/cancelRequest')
  server.answer(
    method,
    Array.from({ length: 1000 }, (_, i) => ({
      position: { line: 1200, character: i % 4 },
      label: 'hello'
    }))
  )
  await vi.advanceTimersByTimeAsync(20)
  expect(view.rows.labels[0]!.length).toBe(512)
})

it('keeps huge folded gaps and clipped tails out of translation requests', async () => {
  const { server, view } = await open('a\n'.repeat(5000) + 'x'.repeat(100000), { caret: 0 })
  const method = 'textDocument/inlayHint'
  view.fold(0, 4900)
  view.flush()
  await vi.advanceTimersByTimeAsync(60)
  expect(server.last(method).range.end.line).toBe(0)
  server.answer(method, [{ position: { line: 0, character: 0 }, label: 'first' }])
  await vi.advanceTimersByTimeAsync(5)
  expect(server.last(method).range.start.line).toBe(4901)
  server.answer(method, [{ position: { line: 4901, character: 0 }, label: 'last' }])
  await vi.advanceTimersByTimeAsync(5)
  expect(view.rows.labels[0]!.labels.map(l => l.text)).toEqual([' first', ' last'])
  view.scrollToLine(5000)
  view.flush()
  await vi.advanceTimersByTimeAsync(60)
  expect(server.last(method).range.end.character).toBeLessThanOrEqual(65536)
})

it('bounds retained translation text across labels and tooltips', async () => {
  const { server, view } = await open('entry')
  await vi.advanceTimersByTimeAsync(60)
  server.answer('textDocument/inlayHint', [
    { position: { line: 0, character: 2 }, label: 'a'.repeat(50000), tooltip: 'b'.repeat(50000) }
  ])
  await vi.advanceTimersByTimeAsync(30)
  const label = view.rows.labels[0]!.labels[0]!
  expect(label.text.length + label.title!.length).toBe(65536)
})

it('drops mapped labels once a file grows past the server limit', async () => {
  const { model, server, view, features } = await open('entry', { caret: 0 })
  await vi.advanceTimersByTimeAsync(60)
  const method = 'textDocument/inlayHint'
  server.answer(method, [{ position: { line: 0, character: 2 }, label: 'hi' }])
  await vi.advanceTimersByTimeAsync(20)
  expect(view.rows.labels[0]!.length).toBe(1)
  model.edit({ changes: [{ from: 5, to: 5, insert: model.text.create('x'.repeat(4_000_000)) }] })
  await vi.advanceTimersByTimeAsync(450)
  expect(view.rows.labels[0]!.length).toBe(0)
  features.dispose()
  view.dispose()
  model.dispose()
})

it('does not ask again for lines that only wrap while they scroll into view', async () => {
  const { server, view } = await open('word '.repeat(60).concat('\n').repeat(400), { caret: 0 })
  view.setOptions({ wraps: true })
  view.flush()
  const asked = () => server.methods().filter(m => m === 'textDocument/inlayHint').length
  await vi.advanceTimersByTimeAsync(60)
  server.answer('textDocument/inlayHint', [])
  await vi.advanceTimersByTimeAsync(20)
  const before = asked()
  for (let line = 5; line <= 30; line += 5) {
    view.scrollToLine(line)
    view.flush()
    await vi.advanceTimersByTimeAsync(60)
  }
  expect(asked()).toBe(before)
})

it('asks for lines that come back when they are unfolded', async () => {
  const { server, view } = await open('a\n'.repeat(5000), { caret: 0 })
  const method = 'textDocument/inlayHint'
  view.fold(0, 4900)
  view.flush()
  await vi.advanceTimersByTimeAsync(60)
  server.answer(method, [])
  await vi.advanceTimersByTimeAsync(5)
  server.answer(method, [])
  await vi.advanceTimersByTimeAsync(20)
  view.unfoldAll()
  view.flush()
  await vi.advanceTimersByTimeAsync(60)
  expect(server.last(method).range.start.line).toBe(0)
  expect(server.last(method).range.end.line).toBeGreaterThan(20)
})

it('keeps the colors on both sides of a fold when there are too many', async () => {
  const { server, view, features } = await open('a\n'.repeat(5000), {
    languageId: 'javascript',
    caret: 0
  })
  const method = 'textDocument/semanticTokens/range'
  const { colors } = (features as unknown as { colors: { colors: MarkSet } }).colors
  // Colors of lines that were visible before.
  const old = Array.from({ length: 4000 }, (_, index) => 2 * (index + 500))
  const starts = Int32Array.from([...old, ...old, ...old].toSorted((a, b) => a - b)).subarray(
    0,
    9960
  )
  colors.set(
    starts,
    starts.map(from => from + 1),
    starts.map(() => 1)
  )
  view.fold(1, 4900)
  view.flush()
  await vi.advanceTimersByTimeAsync(60)
  const { line } = server.last(method).range.end
  expect(line).toBe(1)
  server.answer(method, { data: [0, 0, 1, 0, 0] })
  await vi.advanceTimersByTimeAsync(5)
  const many = Array.from({ length: 60 }, (_, index) => [index ? 1 : 4902, 0, 1, 0, 0]).flat()
  server.answer(method, { data: many })
  await vi.advanceTimersByTimeAsync(20)
  const found = new MarkBuffer()
  colors.collect(0, 2, found)
  expect(found.length).toBe(1)
})

it('asks again for hints that there was no room for', async () => {
  const { server, view } = await open('entry\n'.repeat(5000), { caret: 0 })
  const method = 'textDocument/inlayHint'
  const asked = () => server.methods().filter(name => name === method).length
  await vi.advanceTimersByTimeAsync(60)
  const answer = async (perLine: number) => {
    const { start, end } = server.last(method).range
    const hints = Array.from({ length: (end.line - start.line) * perLine }, (_, index) => ({
      position: { line: start.line + Math.floor(index / perLine), character: index % perLine },
      label: 'hi'
    }))
    server.answer(method, hints)
    await vi.advanceTimersByTimeAsync(60)
  }
  const scrollTo = async (line: number) => {
    view.scrollToLine(line)
    view.flush()
    await vi.advanceTimersByTimeAsync(100)
  }
  await answer(1)
  let before = asked()
  await scrollTo(20)
  expect(asked()).toBe(before)
  await scrollTo(1000)
  await answer(5)
  before = asked()
  // Without scrolling, there is nothing more to ask for.
  view.flush()
  await vi.advanceTimersByTimeAsync(1000)
  expect(asked()).toBe(before)
  await scrollTo(1030)
  expect(asked()).toBe(before + 1)
})

it('cycles mirrored snippet choices and resolves only local filename variables', async () => {
  const { model, features, press } = await open('')
  features.snippets.insert(
    [{ from: 0, to: 0 }],
    '${1|foo,bar|} $1 $TM_FILENAME ${TM_FILENAME_BASE} $CLIPBOARD'
  )
  expect(model.text.toString()).toBe('foo foo a.json a ')
  expect(press('ArrowDown', { altKey: true })).toBe(true)
  expect(model.text.toString()).toBe('bar bar a.json a ')
  expect(press('Tab')).toBe(true)
  features.dispose()
})

it('mirrors a temporary name in a single notification, tracks the second caret and undoes both', async () => {
  const { model, server, press } = await open('t.foo=1;return t.foo;', {
    caret: 20,
    linkedEditing: true,
    capabilities: { linkedEditingRangeProvider: true }
  })
  const link = async () => {
    await vi.advanceTimersByTimeAsync(200)
    server.answer('textDocument/linkedEditingRange', {
      ranges: [2, 17].map(character => ({
        start: { line: 0, character },
        end: { line: 0, character: character + 3 }
      }))
    })
    await vi.advanceTimersByTimeAsync(1)
  }
  await link()
  typeText(model, 'x')
  expect(model.text.toString()).toBe('t.foox=1;return t.foox;')
  await vi.advanceTimersByTimeAsync(1)
  expect(mainRange(model.selection).head).toBe(22)
  expect(server.texts.get(URI)).toBe(model.text.toString())
  expect(server.methods().filter(m => m === 'textDocument/didChange')).toHaveLength(1)
  model.undo()
  expect(model.text.toString()).toBe('t.foo=1;return t.foo;')
  await link()
  expect(press('Escape')).toBe(true)
  typeText(model, 'y')
  expect(model.text.toString()).toBe('t.foo=1;return t.fooy;')
})

it('keeps collapsed ranges when refreshing and cancels a stale highlight', async () => {
  const { model, view, server } = await open('foo\na\nb\nc', {
    caret: 1,
    capabilities: { foldingRangeProvider: true, documentHighlightProvider: true }
  })
  await vi.advanceTimersByTimeAsync(190)
  server.answer('textDocument/foldingRange', [{ startLine: 0, endLine: 2 }])
  await vi.advanceTimersByTimeAsync(1)
  expect(view.foldableBelow(0)).toBe(2)
  view.toggleFold(0)
  const id = server.sent.find(m => m.method === 'textDocument/documentHighlight')!.id
  model.select(singleSelection(2))
  expect(server.last('$/cancelRequest')).toEqual({ id })
  typeText(model, 'z')
  await vi.advanceTimersByTimeAsync(460)
  server.answer('textDocument/foldingRange', [])
  await vi.advanceTimersByTimeAsync(1)
  expect(view.layout.hiddenBelow(0)).toBe(2)
})

it('offers no fix when a server returns disabled actions, refactors or empty edits', async () => {
  const { features, server } = await open('a', {
    caret: 0,
    quickFix: vi.fn(),
    capabilities: { codeActionProvider: true }
  })
  const range = { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } }
  server.notify('textDocument/publishDiagnostics', {
    uri: URI,
    diagnostics: [{ range, message: 'Oops' }]
  })
  await vi.advanceTimersByTimeAsync(200)
  server.answer('textDocument/codeAction', [
    {
      title: 'Fix',
      disabled: { reason: 'unavailable' },
      command: { title: 'Fix', command: 'fix' }
    },
    { title: 'Refactor', kind: 'refactor', command: { title: 'Extract', command: 'extract' } },
    { title: 'Empty', kind: 'quickfix', edit: { changes: { [URI]: [] } } }
  ])
  const shown = features.hover.showAt(0)
  server.answer('textDocument/hover', null)
  await shown
  expect(document.querySelector('.pegea-hover')!.textContent).not.toContain('Quick fix')
})

it('expands a selection then restores its direction and exact range', async () => {
  const { features, model, server } = await open('abc d', {
    capabilities: { selectionRangeProvider: true }
  })
  await vi.advanceTimersByTimeAsync(1)
  model.select(singleSelection(2, 1))
  const selected = features.local!.select(true)
  server.answer('textDocument/selectionRange', [
    { range: { start: { line: 0, character: 0 }, end: { line: 0, character: 3 } } }
  ])
  await selected
  expect(model.selection).toEqual(singleSelection(0, 3))
  await features.local!.select(false)
  expect(model.selection).toEqual(singleSelection(2, 1))
})

it('keeps typing in the replacement language after the previous attachment ends', async () => {
  const { client, view, features, type } = await open('')
  const next = client.attach(view, URI, 'jsonc', { openLocations: vi.fn() })
  const typed = vi.spyOn(next.completion, 'onTyped')
  features.dispose()
  type('a')
  expect(typed).toHaveBeenCalledWith('a')
  next.dispose()
  expect(view.onTyped).toBeUndefined()
  view.dispose()
  client.disconnect()
})
