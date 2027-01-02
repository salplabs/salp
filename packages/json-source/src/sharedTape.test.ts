import { Strings } from '@salplabs/columns'
import { EditorDocument, Text } from '@salplabs/pegea/document'
import { afterEach, expect, it, vi } from 'vite-plus/test'
import { SharedTape, TapeReader } from './sharedTape'
import { valueOf } from './snapshot'
import { NONE, Tape } from './tape'

const updates = vi.spyOn(Tape.prototype, 'update')
const wholeReads = vi.spyOn(Tape.prototype as never as { readAll(): boolean }, 'readAll')
afterEach(() => {
  updates.mockClear()
  wholeReads.mockClear()
})

const SOURCE = '{"a":{"x":1,"y":[1,2]},"b":[{"n":1},{"n":2},{"n":3}],"c":"text"}'

function open(source = SOURCE) {
  const document = new EditorDocument(source)
  const edit = (from: number, to: number, insert: string) =>
    document.edit({ changes: [{ from, to, insert: Text.of(insert) }] })
  const replace = (old: string, value: string) => {
    const from = document.text.toString().indexOf(old)
    expect(from).toBeGreaterThanOrEqual(0)
    edit(from, from + old.length, value)
  }
  return { document, edit, replace }
}

it('only tracks tags for views that assign them, even after the first edit', () => {
  const { document, replace } = open()
  const tape = SharedTape.of(document).tape
  const addTags = vi.spyOn(tape, 'addTags')
  const listener = vi.fn()
  const first = new TapeReader(document, listener)
  const second = new TapeReader(document, listener)
  replace('"x":1', '"z":0,"x":1')
  first.dispose()
  expect(() => first.tags).toThrow('disposed')
  first.resume()
  expect(first.isPaused).toBe(true)
  expect(listener).toHaveBeenCalledTimes(2)
  expect(addTags).not.toHaveBeenCalled()
  second.tags.set(tape.find('/a/x'), 7)
  replace('"z":0,', '')
  expect(second.tags.of(tape.find('/a/x'))).toBe(7)
  expect(addTags).toHaveBeenCalledOnce()
  second.dispose()
  expect(document.structure).toBeUndefined()
})

/** A reader that gives every entry a number, and follows these the way a view does. */
function read(document: EditorDocument) {
  const heard: boolean[] = []
  const places = new Int32Array(1 << 16).fill(NONE)
  const lost: number[] = []
  const reader: TapeReader = new TapeReader(document, isWhole => {
    heard.push(isWhole)
    const { tags, shared } = reader
    const { isBroken } = shared.tape
    if (isBroken && !isWhole) return
    tags.follow(isWhole, places, tag => {
      lost.push(tag)
      places[tag] = NONE
    })
  })
  const { tape } = reader.shared
  let next = 0
  const number = () => {
    for (let at = 0; at < tape.count; at++)
      if (reader.tags.of(at) === NONE) {
        places[next] = at
        reader.tags.set(at, next++)
      }
  }
  number()
  const check = () => {
    for (let at = 0; at < tape.count; at++) {
      const tag = reader.tags.of(at)
      if (tag !== NONE) expect(places[tag]).toBe(at)
    }
    const { length } = places.subarray(0, next).filter(place => place !== NONE)
    const tagged = Array.from({ length: tape.count }, (_, at) => reader.tags.of(at))
    expect(length).toBe(tagged.filter(tag => tag !== NONE).length)
  }
  return { reader, tape, heard, lost, places, number, check }
}

const isFollowed = (document: EditorDocument) => SharedTape.of(document).isLive

it('reads a text once and follows each edit once, however many readers there are', () => {
  const { document, replace } = open()
  const readers = [read(document), read(document), read(document)]
  valueOf(document, document)
  expect(new Set(readers.map(({ tape }) => tape)).size).toBe(1)
  expect(wholeReads).toHaveBeenCalledTimes(1)
  replace('"x":1', '"x":25')
  replace('{"n":2},', '')
  valueOf(document, document)
  expect(updates).toHaveBeenCalledTimes(2)
  expect(wholeReads).toHaveBeenCalledTimes(1)
  for (const { heard, check, lost } of readers) {
    expect(heard).toEqual([false, false])
    expect(lost).toHaveLength(2)
    check()
  }
})

it('costs nothing before the first reader and after the last one', () => {
  const { document, replace } = open()
  replace('"x":1', '"x":2')
  expect(document.structure).toBeUndefined()
  const first = read(document)
  const second = read(document)
  first.reader.dispose()
  expect(isFollowed(document)).toBe(true)
  second.reader.dispose()
  second.reader.dispose()
  expect(document.structure).toBeUndefined()
  updates.mockClear()
  replace('"x":2', '"x":3')
  expect(updates).not.toHaveBeenCalled()
  expect(first.heard).toEqual([])
  expect(read(document).tape.value(0)).toEqual(JSON.parse(document.text.toString()))
})

it('catches up with one edit after a pause that everything takes', () => {
  const { document, replace } = open()
  const { reader, tape, heard, check } = read(document)
  const third = reader.tags.of(tape.find('/b/2'))
  reader.pause()
  expect(isFollowed(document)).toBe(false)
  replace('"x":1', '"x":2')
  replace('"y":[1,2]', '"y":[1,2,3]')
  expect(updates).not.toHaveBeenCalled()
  reader.resume()
  expect(updates).toHaveBeenCalledTimes(1)
  expect(heard).toEqual([false])
  expect(tape.damage.end - tape.damage.first).toBeLessThan(8)
  expect(reader.tags.of(tape.find('/b/2'))).toBe(third)
  check()
  reader.pause()
  reader.resume()
  expect(heard).toHaveLength(1)
})

it('keeps the numbers of a paused reader while others go on', () => {
  const { document, replace } = open()
  const paused = read(document)
  const other = read(document)
  const { tape, reader } = paused
  const third = reader.tags.of(tape.find('/b/2'))
  const second = reader.tags.of(tape.find('/b/1'))
  reader.pause()
  replace('"c"', '"renamed"')
  replace('{"n":2},', '')
  replace('"b":[', '"b":[0,')
  replace('"text"', '"te')
  expect(paused.heard).toEqual([])
  reader.resume()
  // The last text that could be read is what both show.
  expect(paused.heard).toEqual([true])
  expect(reader.tags.of(tape.find('/b/2'))).toBe(third)
  expect(paused.lost).toContain(second)
  paused.check()
  replace('"te', '"text"')
  expect(paused.heard).toEqual([true, false])
  paused.check()
  other.check()
})

it('opens a second reader on a broken text with the structure from before', () => {
  const { document, replace } = open()
  const first = read(document)
  replace('"text"', '"te\\q"')
  const second = read(document)
  expect(second.tape.isBroken).toBe(true)
  expect(second.tape.find('/b/2/n')).not.toBe(NONE)
  expect(second.tape.string(second.tape.find('/c'))).toBe('te\\q')
  replace('\\q', '')
  replace('{"n":1},', '')
  first.check()
  second.check()
  expect(second.heard).toEqual([false, false])
})

it('tells everyone in order when a listener edits the text or leaves', () => {
  const { document, replace } = open()
  // Ahead of the tape, so its edit arrives there before the one that caused it.
  let isDone = false
  document.subscribe(() => {
    if (isDone) return
    isDone = true
    replace('{"n":3}', '{"n":3},4')
  })
  const first = read(document)
  let nested: (() => void) | undefined
  const editor: TapeReader = new TapeReader(document, () => {
    nested?.()
  })
  const last = read(document)
  replace('{"n":2},', '')
  expect(first.tape.value(0)).toEqual(JSON.parse(document.text.toString()))
  first.check()
  last.check()
  nested = () => {
    nested = undefined
    editor.dispose()
    replace('"y":[1,2]', '"z":[2]')
  }
  replace('{"n":1},', '')
  expect(first.tape.value(0)).toEqual(JSON.parse(document.text.toString()))
  expect(first.heard.slice(-2)).toEqual([false, false])
  // It has missed the first of two.
  expect(last.heard.at(-1)).toBe(true)
  first.check()
  last.check()
})

it('ignores another language', () => {
  const { document, replace } = open()
  const { heard, tape, check } = read(document)
  document.language = { ...document.language }
  expect(heard).toEqual([])
  expect(tape.text).toBe(document.text)
  replace('{"n":2},', '')
  expect(updates).toHaveBeenCalledTimes(1)
  expect(heard).toEqual([false])
  check()
})

it('gives every reader the numbers that it would have alone, after thousands of edits', () => {
  let seed = 7
  const random = (limit: number) => {
    seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff
    return (seed >>> 8) % limit
  }
  const PIECES = ['"k":1,', '{"a":1},', '1,', ',[]', '/*c*/', '//d\n', '"', '{', ']', '7', '\\', '']
  const { document, edit } = open()
  const alone = { tape: new Tape(document.text, new Strings()), tags: null as never as Tags }
  alone.tags = alone.tape.addTags()
  document.subscribe(({ after, changes }) => alone.tape.update(after, changes))
  const readers = [read(document), read(document)]
  const copy = () => {
    for (let at = 0; at < alone.tape.count; at++) alone.tags.set(at, readers[0]!.reader.tags.of(at))
  }
  copy()
  let repaired = 0
  for (let step = 0; step < 6000; step++) {
    const { reader } = readers[1]!
    if (!random(9)) {
      if (reader.isPaused) reader.resume()
      else reader.pause()
    }
    if (alone.tape.isBroken && !random(3))
      while (alone.tape.isBroken) document.history.undo(document, null as never)
    else {
      const from = random(document.text.length + 1)
      edit(from, Math.min(document.text.length, from + random(5)), PIECES[random(PIECES.length)]!)
    }
    const { tape } = reader.shared
    expect(tape.isBroken).toBe(alone.tape.isBroken)
    if (tape.isBroken) continue
    repaired++
    expect(tape.count).toBe(alone.tape.count)
    const [{ reader: first }] = readers as [ReturnType<typeof read>]
    for (let at = 0; at < tape.count; at++) expect(first.tags.of(at)).toBe(alone.tags.of(at))
    for (const view of readers) if (!view.reader.isPaused) view.check()
    expect(valueOf(document, document)).toEqual(tape.value(0))
    if (!random(4)) {
      readers[0]!.number()
      copy()
    }
  }
  expect(repaired).toBeGreaterThan(1000)
})

type Tags = ReturnType<Tape['addTags']>
interface Value {
  a: { x: number; y: number[] }
  b: { n: number }[]
}

it('publishes values that share what is the same, across skipped and broken versions', () => {
  const { document, replace } = open()
  const { text, version } = document
  const value = () => valueOf(document, document) as Value
  const before = value()
  expect(value()).toBe(before)
  replace('"n":2', '"n":20')
  replace('"n":20', '"n":21')
  replace('{"n":1},', '')
  const next = value()
  expect(next).toEqual(JSON.parse(document.text.toString()))
  expect(next.a).toBe(before.a)
  expect(next.b[1]).toBe(before.b[2])
  replace('"x":1', '"x":-')
  expect(value).toThrow('This file is not valid JSON.')
  replace('"x":-', '"x":-5')
  expect(value().a).toEqual({ x: -5, y: [1, 2] })
  expect(value().b).toBe(next.b)
  // What was published before stays as it was, and an older version can still be read.
  expect(before).toEqual(JSON.parse(SOURCE))
  expect(valueOf(document, { text, version })).toEqual(before)
  expect(value().b).toBe(next.b)
})

it('uses a known edit without comparing texts, but only for the version that it is from', () => {
  const { document, replace } = open()
  const value = (edit?: Parameters<typeof valueOf>[2]) => valueOf(document, document, edit) as Value
  const { a } = value()
  const compare = vi.spyOn(Text.prototype, 'common')
  const from = SOURCE.indexOf('2}')
  replace('"n":2', '"n":34')
  expect(value({ base: 0, from, to: from + 1, added: 2 }).a).toBe(a)
  expect(compare).not.toHaveBeenCalled()
  replace('"n":34', '"n":5')
  replace('"n":1', '"n":6')
  expect(value({ base: 0, from, to: from + 2, added: 1 }).b.map(({ n }) => n)).toEqual([6, 5, 3])
  expect(compare).toHaveBeenCalled()
  compare.mockRestore()
})

it('hands the tape of a value to the first reader and takes it back', () => {
  const { document, replace } = open()
  const before = valueOf(document, document) as Value
  replace('"n":3', '"n":4')
  expect(updates).not.toHaveBeenCalled()
  const { reader, check } = read(document)
  expect(updates).toHaveBeenCalledTimes(1)
  replace('{"n":1},', '')
  check()
  expect((valueOf(document, document) as Value).a).toBe(before.a)
  reader.dispose()
  expect(isFollowed(document)).toBe(false)
  replace('"n":4', '"n":7')
  expect((valueOf(document, document) as Value).b[0]).toEqual({ n: 2 })
  expect((valueOf(document, document) as Value).a).toBe(before.a)
  expect(wholeReads).toHaveBeenCalledTimes(1)
})

it('forgets old names once nobody has numbers for them', () => {
  const { document, edit } = open('{"name_0":1}')
  valueOf(document, document)
  const { strings } = SharedTape.of(document)
  for (let at = 1; at < 1100; at++) {
    edit(2, document.text.toString().indexOf('"', 2), `name_${at}`)
    valueOf(document, document)
  }
  expect(SharedTape.of(document).strings).not.toBe(strings)
  expect(SharedTape.of(document).strings.size).toBeLessThan(1100)
})

it('still notifies views when an earlier preview listener applies the edit first', () => {
  const { document, replace } = open()
  document.subscribe(() => valueOf(document, document))
  const view = read(document)
  replace('{"n":2},', '')
  expect(updates).toHaveBeenCalledTimes(1)
  expect(view.heard).toEqual([false])
  expect(view.lost).toHaveLength(2)
  view.check()
})
