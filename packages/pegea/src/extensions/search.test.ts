// @vitest-environment jsdom
import { afterEach, beforeAll, expect, it, vi } from 'vite-plus/test'
import { MarkBuffer } from '../marks/markSet'
import { typeText } from '../model/commands'
import { mainRange, singleSelection } from '../model/selection'
import { Text } from '../text/text'
import { createEditor, stubPage } from '../testPage'
import { Matcher, type SearchQuery } from './matcher'
import { linkedEditing } from './linkedEditing'
import { Search } from './search'
import { SelectionMatches } from './selectionMatches'

beforeAll(() => stubPage())
afterEach(() => vi.useRealTimers())

function placesOf(query: SearchQuery, text: string): string[] {
  const found = new MarkBuffer()
  new Matcher(query).find(Text.of(text), 0, text.length + 1, found)
  return Array.from(
    { length: found.length },
    (_, index) => `${found.from[index]!}-${found.to[index]!}`
  )
}

it('finds literal text, words and patterns', () => {
  const text = 'entry Entry entries\n"entry"\n'
  expect(placesOf({ text: 'entry' }, text)).toEqual(['0-5', '6-11', '21-26'])
  expect(placesOf({ text: 'entry', matchesCase: true }, text)).toEqual(['0-5', '21-26'])
  expect(placesOf({ text: 'entr', wholeWord: true }, text)).toEqual([])
  expect(placesOf({ text: '^"', isRegex: true }, text)).toEqual(['20-21'])
  expect(placesOf({ text: '\\w+$', isRegex: true }, text)).toEqual(['12-19'])
  expect(placesOf({ text: '\\"', isRegex: true }, text)).toEqual(['20-21', '26-27'])
  expect(placesOf({ text: 's\\n"' }, text)).toEqual(['18-21'])
  expect(placesOf({ text: '$', isRegex: true }, 'a\nb')).toEqual(['1-1', '3-3'])
  expect(placesOf({ text: '.' }, 'a.b')).toEqual(['1-2'])
  expect(new Matcher({ text: '(', isRegex: true }).error).toBeTruthy()
})

it('finds the same in a text of many windows as in one string', () => {
  const text = Array.from({ length: 30_000 }, (_, index) => `{ "a${index}": ${index % 7} }`).join(
    '\n'
  )
  for (const pattern of ['^\\{ "a\\d*1"', '7": 0 \\}\\n\\{ "a\\d+', 'a1+"']) {
    const expected = Array.from(
      text.matchAll(new RegExp(pattern, 'gimu')),
      ({ index, 0: match }) => `${index}-${index + match.length}`
    )
    expect(placesOf({ text: pattern, isRegex: true }, text)).toEqual(expected)
  }
})

const selected = ({ model }: ReturnType<typeof createEditor>) => {
  const { anchor, head } = mainRange(model.selection)
  return [anchor, head]
}

it('goes around and tells which match is selected', () => {
  const editor = createEditor('one two one two one')
  const search = new Search(editor.view)
  search.query = { text: 'one' }
  expect(search.count).toBe(3)
  expect(search.index).toBe(0)
  search.go(1)
  expect(selected(editor)).toEqual([0, 3])
  search.go(1)
  expect(search.index).toBe(2)
  search.go(-1)
  search.go(-1)
  expect(search.index).toBe(3)
  search.selectAll()
  expect(editor.model.selection.ranges).toHaveLength(3)
  expect(editor.model.selection.main).toBe(2)
})

it.each([1, 300_000])('steps past empty matches even during a scan (%i)', length => {
  const editor = createEditor('a\nb\n' + 'x'.repeat(length))
  const search = new Search(editor.view)
  search.query = { text: '$', isRegex: true }
  search.go(1)
  expect(selected(editor)).toEqual([1, 1])
  search.go(1)
  expect(selected(editor)).toEqual([3, 3])
  search.dispose()
})

it('keeps up with typing', () => {
  const { model, view } = createEditor('one\n'.repeat(1000))
  const search = new Search(view)
  search.query = { text: 'one' }
  model.select(singleSelection(5))
  typeText(model, 'x')
  expect(search.count).toBe(999)
  model.undo()
  expect(search.count).toBe(1000)
  model.edit({ changes: [{ from: 0, to: 0, insert: model.text.create('one one\n') }] })
  expect(search.count).toBe(1002)
})

it('replaces one after another, and all at once', () => {
  const editor = createEditor('"aa": 1, "bb": 2')
  const { model, view } = editor
  const search = new Search(view)
  search.query = { text: '"(\\w+)": (\\d)', isRegex: true, replacement: '$1=$2\\n' }
  search.replace()
  expect(model.text.toString()).toBe('"aa": 1, "bb": 2')
  search.replace()
  expect(model.text.toString()).toBe('aa=1\n, "bb": 2')
  expect(selected(editor)).toEqual([7, 14])
  expect(search.replaceAll()).toBe(1)
  expect(model.text.toString()).toBe('aa=1\n, bb=2\n')
  search.query = { text: '^', isRegex: true, replacement: '// ' }
  search.replaceAll()
  expect(model.text.toString()).toBe('// aa=1\n// , bb=2\n// ')
})

it('replaces thousands of matches with few changes', () => {
  const { model, view } = createEditor('a b\n'.repeat(5000))
  const search = new Search(view)
  search.query = { text: 'a', replacement: 'cc' }
  let changed = 0
  model.subscribe(({ changes }) => (changed += changes.length))
  expect(search.replaceAll()).toBe(5000)
  expect(changed).toBe(1)
  expect(model.text.toString()).toBe('cc b\n'.repeat(5000))
  model.undo()
  expect(search.count).toBe(5000)
})

it('lets the first frame paint before scanning the rest of a large file', async () => {
  vi.useFakeTimers()
  const { model, view } = createEditor('start\n' + 'a'.repeat(1 << 20) + 'tail')
  const search = new Search(view)
  try {
    search.query = { text: 'tail' }
    await vi.advanceTimersByTimeAsync(8)
    expect(search.isComplete).toBe(false)
    search.query = { text: 'start' }
    await vi.advanceTimersByTimeAsync(100)
    expect(search.count).toBe(1)
    expect(search.go(1)).toBe(true)
    expect(mainRange(model.selection).head).toBe(5)
  } finally {
    search.dispose()
    view.dispose()
    model.dispose()
  }
})

it('shows visible matches before it has gone through a large text', async () => {
  vi.spyOn(performance, 'now').mockImplementation(
    (
      now => () =>
        (now += 10)
    )(0)
  )
  const { model, view } = createEditor('find me\n'.repeat(60_000))
  const search = new Search(view)
  search.query = { text: 'me' }
  expect(search.isComplete).toBe(false)
  view.flush()
  expect(view.dom.querySelectorAll('.salp-code-box').length).toBeGreaterThan(5)
  expect(search.go(1)).toBe(true)
  expect(mainRange(model.selection).head).toBe(7)
  await vi.waitFor(() => expect(search.isComplete).toBe(true))
  expect(search.count).toBe(60_000)
  vi.restoreAllMocks()
})

it('frames the selected match', () => {
  const { model, view } = createEditor('ab ab\nab')
  const search = new Search(view)
  search.query = { text: 'ab' }
  const frames = () => {
    view.flush()
    return view.dom.querySelectorAll('[style*="match-selected"]').length
  }
  model.select(singleSelection(1))
  expect(frames()).toBe(0)
  search.go(1)
  expect(frames()).toBe(1)
  model.select(singleSelection(1))
  expect(frames()).toBe(0)
  search.dispose()
})

it('highlights the other places of the selected text', () => {
  const { model, view } = createEditor('ab ab\nab')
  const matches = new SelectionMatches(view)
  const boxes = () => view.dom.querySelectorAll('[style*="same-text"]').length
  model.select(singleSelection(0, 2))
  view.flush()
  expect(boxes()).toBe(2)
  model.select(singleSelection(3))
  view.flush()
  expect(boxes()).toBe(0)
  matches.dispose()
})

it('scans selection highlights once per window and keeps matches inside the covered range', () => {
  // The run of five crosses the 65,536-character window. The final pair straddles the overscan edge.
  const source = ('aa aa'.padEnd(65_535) + 'aaaaa').padEnd(69_999) + 'aa'
  const { model, view } = createEditor(source)
  vi.spyOn(view, 'visibleRange', 'get').mockReturnValue({ from: 0, to: 35_000 })
  const shown = vi.spyOn(view, 'showMarks')
  const matches = new SelectionMatches(view)
  const slice = vi.spyOn(model.text, 'slice')
  model.select(singleSelection(5, 3))
  const found = new MarkBuffer()
  shown.mock.calls[0]![0].collect(0, source.length, found)
  expect(Array.from(found.from.subarray(0, found.length))).toEqual([0, 65_535, 65_537])
  expect(Array.from(found.to.subarray(0, found.length))).toEqual([2, 65_537, 65_539])
  expect(slice.mock.calls.filter(([from, to]) => to - from > 2)).toHaveLength(2)
  model.select(singleSelection(0, 2))
  found.clear()
  shown.mock.calls[0]![0].collect(0, source.length, found)
  expect(Array.from(found.from.subarray(0, found.length))).toEqual([3, 65_535, 65_537])
  matches.dispose()
  view.dispose()
})

it('keeps reversed and separate scopes anchored while navigating, replacing and undoing', () => {
  const { model, view } = createEditor('aa aa aa aa')
  model.select({
    ranges: [
      { anchor: 2, head: 0 },
      { anchor: 6, head: 8 }
    ],
    main: 1
  })
  const search = new Search(view)
  search.query = { text: 'aa', replacement: 'word', inSelection: true }
  expect(search.count).toBe(2)
  expect(search.go(1)).toBe(true)
  expect(search.replaceAll()).toBe(2)
  expect(model.text.toString()).toBe('word aa word aa')
  expect(model.undo()).toBe(true)
  expect(search.count).toBe(2)
  search.query = { text: 'aa ', inSelection: true }
  expect(search.count).toBe(0)
  search.query = { text: 'aa' }
  expect(search.count).toBe(4)
  search.dispose()
  view.dispose()
})

it('counts zero-width edges once, never escaping the scope or read-only mode', () => {
  const { model, view } = createEditor('one\ntwo\nthree', { readOnly: true })
  model.select(singleSelection(4, 7))
  const search = new Search(view)
  search.query = { text: '^|$', isRegex: true, inSelection: true, replacement: 'X' }
  expect(search.count).toBe(2)
  expect(search.replaceAll()).toBe(0)
  expect(search.selectAll()).toBe(true)
  expect(model.selection.ranges.map(r => r.head)).toEqual([4, 7])
  search.dispose()
  view.dispose()
})

it('cancels stale dense replacement work and commits the live one as a single undo', async () => {
  vi.useFakeTimers()
  const source = 'ab '.repeat(40000)
  const { model, view } = createEditor(source)
  model.select(singleSelection(0, source.length))
  const search = new Search(view)
  const clock = vi.spyOn(performance, 'now')
  let tick = 0
  clock.mockImplementation(() => (tick += 5))
  try {
    search.query = { text: '(a)b', isRegex: true, inSelection: true, replacement: '$1' }
    const stale = search.replaceAll()
    search.query = { ...search.query, replacement: '$1!' }
    await vi.runAllTimersAsync()
    expect(await stale).toBe(0)
    expect(model.text.toString()).toBe(source)
    const live = search.replaceAll()
    await vi.runAllTimersAsync()
    expect(await live).toBe(40000)
    expect(model.text.toString()).toBe('a! '.repeat(40000))
    expect(model.undo()).toBe(true)
    expect(model.text.toString()).toBe(source)
  } finally {
    clock.mockRestore()
    search.dispose()
    view.dispose()
  }
})

it('keeps dense disjoint scopes separate across a replacement', () => {
  const { model, view } = createEditor('a'.repeat(800) + 'gap' + 'a'.repeat(800))
  model.select({
    ranges: [
      { anchor: 0, head: 800 },
      { anchor: 803, head: 1603 }
    ],
    main: 0
  })
  const search = new Search(view)
  search.query = { text: 'a', inSelection: true, replacement: 'xx' }
  expect(search.replaceAll()).toBe(1600)
  search.query = { text: 'gap', inSelection: true }
  expect(search.count).toBe(0)
  search.dispose()
  view.dispose()
})

it('replaces a word all over a large text with few changes', async () => {
  const line = 'a word in a line of text\n'
  const { model, view } = createEditor(line.repeat(20_000))
  const search = new Search(view)
  search.query = { text: 'word', replacement: 'name' }
  let changed = 0
  model.subscribe(({ changes }) => (changed += changes.length))
  expect(await search.replaceAll()).toBe(20_000)
  expect(changed).toBeLessThan(2000)
  expect(model.text.toString()).toBe(line.replace('word', 'name').repeat(20_000))
  search.dispose()
  view.dispose()
})

it('keeps what replaces the text in front of a scope out of it', () => {
  const { model, view } = createEditor('foobar')
  model.select(singleSelection(3, 6))
  const search = new Search(view)
  search.query = { text: 'bar', inSelection: true }
  const edit = (from: number, to: number, insert: string) =>
    model.edit({ changes: [{ from, to, insert: model.text.create(insert) }] })
  edit(0, 3, 'bar')
  expect(search.count).toBe(1)
  // Text that is put in at either end belongs to it.
  edit(3, 3, 'bar')
  edit(9, 9, 'bar')
  expect(search.count).toBe(3)
  search.dispose()
  view.dispose()
})

it('preserves the case of each source after expanding captures', () => {
  const { view, model } = createEditor('FOO Foo foo fOo')
  const search = new Search(view)
  search.query = { text: '(foo)', replacement: 'bar', preserveCase: true, isRegex: true }
  expect(search.replaceAll()).toBe(4)
  expect(model.text.toString()).toBe('BAR Bar bar bar')
  search.dispose()
  view.dispose()
})

it('keeps explicit replacements inside the search scope during linked editing', async () => {
  for (const all of [false, true]) {
    const { model, view } = createEditor('t.foo + t.foo')
    model.select(singleSelection(2, 5))
    linkedEditing(Int32Array.of(2, 10), 3, () => false)(view)
    expect(model.extendEdit).toBeDefined()
    const search = new Search(view)
    search.query = { text: 'foo', replacement: 'bar', inSelection: true }
    if (all) expect(await search.replaceAll()).toBe(1)
    else expect(search.replace()).toBe(true)
    expect(model.text.toString()).toBe('t.bar + t.foo')
    expect(model.extendEdit).toBeUndefined()
    model.undo()
    expect(model.text.toString()).toBe('t.foo + t.foo')
    search.dispose()
    view.dispose()
  }
})

it('does not repeat zero-width matches at a split surrogate pair', async () => {
  const prefix = 'a'.repeat(8191)
  const suffix = '😀' + 'x'.repeat(70000)
  const { model, view } = createEditor(prefix + suffix)
  const search = new Search(view)
  search.query = { text: '(?=😀)', isRegex: true, replacement: '!' }
  expect(await search.replaceAll()).toBe(1)
  expect(model.text.toString()).toBe(prefix + '!' + suffix)
  search.dispose()
  view.dispose()
})

it('drops obsolete whole-word hits while rescanning a large paste', () => {
  const { model, view } = createEditor('foo')
  const search = new Search(view)
  search.query = { text: 'foo', replacement: 'bar', wholeWord: true }
  expect(search.count).toBe(1)
  model.edit({ changes: [{ from: 3, to: 3, insert: model.text.create('x'.repeat(300000)) }] })
  expect(search.isComplete).toBe(false)
  expect(search.go(1)).toBe(false)
  expect(search.replace()).toBe(false)
  expect(model.text.slice(0, 4)).toBe('foox')
  search.dispose()
  view.dispose()
})
