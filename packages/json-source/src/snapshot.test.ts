import { expect, it } from 'vite-plus/test'
import { Strings } from '@salpland/columns'
import { Tape } from './tape'

function open(source: string) {
  const document = { text: source }
  const tape = new Tape<string>(source, new Strings())
  function edit(from: number, to: number, insert: string) {
    document.text = document.text.slice(0, from) + insert + document.text.slice(to)
    tape.update(document.text, [{ from, to, insert }])
  }
  return { document, tape, edit }
}

it('rebuilds the changed path and preserves earlier snapshots across invalid edits', () => {
  const { tape, edit, document } = open('{"bones":[{"uv":[1,2]},{"uv":[3,4]}]}')
  const before = tape.snapshot() as { bones: { uv: number[] }[] }
  const at = document.text.indexOf('2')
  edit(at, at + 1, '-')
  expect(() => tape.snapshot(before)).toThrow()
  edit(at + 1, at + 1, '5')
  const after = tape.snapshot(before) as typeof before
  expect(after.bones[0]?.uv).toEqual([1, -5])
  expect(before.bones[0]?.uv).toEqual([1, 2])
  expect(after.bones[1]).toBe(before.bones[1])
})

it('preserves last-key semantics and treats __proto__ as data', () => {
  const { tape, edit } = open('{"a":{"b":1},"a":{"b":2},"__proto__":{"b":3}}')
  const prior = tape.snapshot()
  edit(10, 11, '8')
  const next = tape.snapshot(prior)
  expect(next).toEqual(JSON.parse(tape.text.toString()))
  const start = tape.text.toString().indexOf('3')
  edit(start, start + 1, '9')
  const changed = tape.snapshot(next)
  expect(changed).toEqual(JSON.parse(tape.text.toString()))
  expect(Object.getPrototypeOf(changed)).toBe(Object.prototype)
})

it('retains the rest of a root object across a scalar edit and reads a renamed key', () => {
  const { tape, edit } = open('{"v":1,"keep":{"children":[1,2]}}')
  const prior = tape.snapshot() as { keep: object }
  edit(5, 6, '1234')
  const next = tape.snapshot(prior) as typeof prior
  expect(next.keep).toBe(prior.keep)
  expect(next).toEqual(JSON.parse(tape.text))
  edit(2, 3, 'version')
  expect(tape.snapshot(next)).toEqual(JSON.parse(tape.text))
})

it('shares intact items across inserts and removals, including an empty damage range', () => {
  const { tape, edit } = open('[{"a":1},{"b":2},{"c":3}]')
  const prior = tape.snapshot() as object[]
  edit(9, 9, '0,1,')
  const next = tape.snapshot(prior) as object[]
  expect(next).toEqual(JSON.parse(tape.text))
  expect(next[0]).toBe(prior[0])
  expect(next[4]).toBe(prior[2])
  edit(9, 13, '')
  const restored = tape.snapshot(next) as object[]
  expect(restored).toEqual(prior)
  expect(restored[2]).toBe(prior[2])
})

it('keeps the items before the last one when that is deleted', () => {
  const { tape, edit } = open('[{"a":1},{"b":2},{"c":3}]')
  const prior = tape.snapshot() as object[]
  edit(17, 24, '')
  const next = tape.snapshot(prior) as object[]
  expect(next).toEqual([{ a: 1 }, { b: 2 }])
  expect(next[1]).toBe(prior[1])
})
