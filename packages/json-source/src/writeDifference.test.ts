import { expect, it } from 'vite-plus/test'
import { EditorDocument } from '@salpland/pegea/document'
import { Edits, SharedTape } from './tapeEntry'

function rewrite(source: string, change: (value: any) => unknown): string {
  const document = new EditorDocument(source)
  const tape = SharedTape.tapeOf(document)
  const edits = new Edits(tape)
  const draft = tape.value(0)
  edits.writeDifference(0, tape.value(0), change(draft) ?? draft)
  document.edit({ changes: edits.finish() })
  return document.text.toString()
}

it('leaves what stays the same as it is written', () => {
  const source = '{\n  // note\n  "keep": [1.0,   2], "size": 1e2\n}\n'
  expect(rewrite(source, () => undefined)).toBe(source)
  expect(rewrite(source, value => void (value.size = 5))).toBe(source.replace('1e2', '5'))
})

it('adds several values to an object that is new itself', () => {
  expect(rewrite('{\n  "keep": 1\n}\n', value => void (value.nested = { a: 10, b: 20 }))).toBe(
    '{\n  "keep": 1,\n  "nested": {\n    "a": 10,\n    "b": 20\n  }\n}\n'
  )
})

it('removes the last member and adds others in one go', () => {
  const change = (value: Record<string, unknown>) => {
    delete value.old
    Object.assign(value, { a: 1, b: { c: 2 } })
  }
  const result = rewrite('{\n  // note\n  "keep": 1,\n  "old": 2 // gone\n}\n', change)
  expect(result).toContain('// note')
  expect(JSON.parse(result.replace(/\/\/.*/g, ''))).toEqual({ keep: 1, a: 1, b: { c: 2 } })
})

it('adds, removes and changes items without touching their neighbours', () => {
  const source = '[\n  { "at": 1 }, // first\n  { "at": 2 },\n  { "at": 3 }\n]\n'
  expect(rewrite(source, items => void items.splice(1, 1))).toBe(
    '[\n  { "at": 1 }, // first\n  { "at": 3 }\n]\n'
  )
  expect(rewrite(source, items => void (items[1].at = 5))).toBe(source.replace('2', '5'))
  expect(rewrite(source, items => void items.push(4))).toContain('{ "at": 3 },\n  4\n]')
})
