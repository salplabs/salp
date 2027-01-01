import { EditorDocument, plainText } from '@salplabs/pegea/document'
import { expect, it, vi } from 'vite-plus/test'
import { readSource, SourceText } from './sourceText'

const open = (source: string) => {
  const { normalized, ending } = readSource(source)
  return new SourceText(new EditorDocument(normalized, plainText).text, ending, source)
}
const edited = (old: SourceText, from: number, to: number, insert: string) => {
  const { text, ending } = old
  return new SourceText(text.replace(from, to, text.create(insert)), ending)
}
const splice = (old: string, { from, to, insert }: { from: number; to: number; insert: string }) =>
  old.slice(0, from) + insert + old.slice(to)

it.each(['\n', '\r\n'])('finds what is new in a file with %j', ending => {
  let seed = 11
  const random = (limit: number) => (seed = (seed * 48271) % 2147483647) % limit
  const pieces = ['', 'a', '\n', '\n\n', '😀', '\uFEFF', '\ud83d', 'word '.repeat(300)]
  let known = open(`\uFEFF${`{ "a": 1 }${ending}`.repeat(2000)}`)
  let received = known.toString()
  let now = known
  const versions = [now]
  for (let step = 0; step < 1000; step++) {
    const { length } = now.text
    const from = random(length + 1)
    now = random(20)
      ? edited(now, from, Math.min(length, from + random(6)), pieces[random(pieces.length)]!)
      : versions[random(versions.length)]!
    if (!random(50)) versions.push(now)
    if (random(3)) continue
    received = splice(received, now.since(known)!)
    known = now
    expect(received === now.toString()).toBe(true)
  }
})

it('does not join the text to find one letter in it', () => {
  const old = open(`${'{ "a": 1 }\r\n'.repeat(20_000)}`)
  const now = edited(old, 11, 11, 'x')
  const join = vi.spyOn(now.text, 'toString')
  const read = vi.spyOn(now.text, 'slice')
  expect(now.since(old)).toEqual({ from: 12, to: 12, insert: 'x' })
  expect(join).not.toHaveBeenCalled()
  expect(read.mock.calls).toEqual([[11, 12]])
})

it.each([
  ['a\r\nb\nc', '\r\n'],
  ['a\r\nb\rc', '\r\n'],
  ['a\rb', '\n']
])('leaves %j alone, whose lines do not all end the same', (source, ending) => {
  const mixed = open(source)
  expect(mixed.ending).toBe(ending)
  const now = edited(mixed, 0, 0, 'x')
  expect(now.since(mixed)).toBeUndefined()
  expect(mixed.since(now)).toBeUndefined()
  expect(edited(now, 0, 0, 'y').since(now)).toEqual({ from: 0, to: 0, insert: 'y' })
})

it('is the whole file in a backup', () => {
  const draft = { path: 'a.json', source: edited(open('{\r\n}'), 1, 1, '\n  "a": 1') }
  expect(JSON.parse(JSON.stringify(draft))).toEqual({
    path: 'a.json',
    source: '{\r\n  "a": 1\r\n}'
  })
})
