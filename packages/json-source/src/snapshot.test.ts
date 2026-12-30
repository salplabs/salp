import { expect, it } from 'vite-plus/test'
import { Strings } from '@salpland/columns'
import { EditorDocument, Text } from '@salpland/pegea/document'
import { Snapshot, strictValueOf } from './snapshot'
import { Tape } from './tape'

function open(source: string) {
  const document = { text: source }
  const tape = new Tape<string>(source, new Strings())
  const snapshot = new Snapshot(tape)
  function edit(from: number, to: number, insert: string) {
    document.text = document.text.slice(0, from) + insert + document.text.slice(to)
    if (tape.update(document.text, [{ from, to, insert }])) snapshot.outdate()
  }
  return { document, tape, edit, read: () => snapshot.read() }
}

it('rebuilds the changed path and preserves earlier snapshots across invalid edits', () => {
  const { edit, document, read } = open('{"bones":[{"uv":[1,2]},{"uv":[3,4]}]}')
  const before = read() as { bones: { uv: number[] }[] }
  const at = document.text.indexOf('2')
  edit(at, at + 1, '-')
  expect(() => read()).toThrow()
  edit(at + 1, at + 1, '5')
  const after = read() as typeof before
  expect(after.bones[0]?.uv).toEqual([1, -5])
  expect(before.bones[0]?.uv).toEqual([1, 2])
  expect(after.bones[1]).toBe(before.bones[1])
})

it('preserves last-key semantics and treats __proto__ as data', () => {
  const { tape, edit, read } = open('{"a":{"b":1},"a":{"b":2},"__proto__":{"b":3}}')
  read()
  edit(10, 11, '8')
  const next = read()
  expect(next).toEqual(JSON.parse(tape.text.toString()))
  const start = tape.text.toString().indexOf('3')
  edit(start, start + 1, '9')
  const changed = read()
  expect(changed).toEqual(JSON.parse(tape.text.toString()))
  expect(Object.getPrototypeOf(changed)).toBe(Object.prototype)
})

it('retains the rest of a root object across a scalar edit and reads a renamed key', () => {
  const { tape, edit, read } = open('{"v":1,"keep":{"children":[1,2]}}')
  const prior = read() as { keep: object }
  edit(5, 6, '1234')
  const next = read() as typeof prior
  expect(next.keep).toBe(prior.keep)
  expect(next).toEqual(JSON.parse(tape.text))
  edit(2, 3, 'version')
  expect(read()).toEqual(JSON.parse(tape.text))
})

it('shares intact items across inserts and removals, including an empty damage range', () => {
  const { tape, edit, read } = open('[{"a":1},{"b":2},{"c":3}]')
  const prior = read() as object[]
  edit(9, 9, '0,1,')
  const next = read() as object[]
  expect(next).toEqual(JSON.parse(tape.text))
  expect(next[0]).toBe(prior[0])
  expect(next[4]).toBe(prior[2])
  edit(9, 13, '')
  const restored = read() as object[]
  expect(restored).toEqual(prior)
  expect(restored[2]).toBe(prior[2])
})

it('keeps the items before the last one when that is deleted', () => {
  const { edit, read } = open('[{"a":1},{"b":2},{"c":3}]')
  const prior = read() as object[]
  edit(17, 24, '')
  const next = read() as object[]
  expect(next).toEqual([{ a: 1 }, { b: 2 }])
  expect(next[1]).toBe(prior[1])
})

it('refuses what the game refuses, wherever the comma came from', () => {
  const PIECES = [',', ', ', '/*,*/', '//,\n', '1', '[2,]', '{}', '"k":1', ']', '}', '', '']
  let seed = 3
  const random = (limit: number) => (seed = (seed * 48271) % 2147483647) % limit
  const strict = (document: EditorDocument) => {
    try {
      return { value: strictValueOf(document) }
    } catch {
      return null
    }
  }
  const document = new EditorDocument('{"a":[1,{"b":2}],"c":{"d":[3,4]}}')
  const count = { good: 0, bad: 0 }
  for (let step = 0; step < 6000; step++) {
    if (!strict(document) && random(3)) document.history.undo(document, null as never)
    else {
      const from = random(document.text.length + 1)
      const to = Math.min(document.text.length, from + random(3))
      const insert = Text.of(PIECES[random(PIECES.length)]!)
      document.edit({ changes: [{ from, to, insert }] })
    }
    const now = strict(document)
    expect(now).toEqual(strict(new EditorDocument(document.text.toString())))
    count[now ? 'good' : 'bad']++
  }
  expect(Math.min(count.good, count.bad)).toBeGreaterThan(500)
  for (const source of ['1', '"a"', 'null', ' true'])
    expect(strict(new EditorDocument(source))).toBeNull()
})
