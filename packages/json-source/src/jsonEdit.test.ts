import { expect, it } from 'vite-plus/test'
import { EditorDocument } from '@salpland/pegea/document'
import { SharedTape, TapeEditor, valueOf } from './tapeEntry'

it('handles BOM, CRLF, comments, trailing commas, duplicate keys, __proto__, escapes and big numbers', () => {
  const raw =
    '\uFEFF{\r\n' +
    '  // header comment\r\n' +
    '  "dup": 1,\r\n' +
    '  "dup": 2,\r\n' +
    '  "__proto__": { "polluted": true },\r\n' +
    '  "escaped": "line1\\n\\u0041\\uD83D\\uDE00",\r\n' +
    '  "big": 9007199254740993,\r\n' +
    '  "list": [1, 2,],\r\n' +
    '}\r\n'
  const document = new EditorDocument(raw.replace(/\r\n/g, '\n'))
  const value = valueOf(document, document) as Record<string, unknown>
  expect(value.dup).toBe(2)
  expect(Object.getPrototypeOf(value)).toBe(Object.prototype)
  expect(Object.getOwnPropertyDescriptor(value, '__proto__')?.value).toEqual({ polluted: true })
  expect(value.escaped).toBe('line1\nA😀')
  expect(value.big).toBe(9007199254740992)
  expect(value.list).toEqual([1, 2])
})

it('merges missing ancestor creates and pairs removes with adds in TapeEditor', () => {
  const document = new EditorDocument('{\n  // note\n  "keep": 1,\n  "old": 2\n}\n')
  const shared = SharedTape.of(document)
  const editor = new TapeEditor(shared.tape)
  editor.remove(shared.tape.named(0, 'old'))
  editor.setPointer('/nested/a', 10)
  editor.setPointer('/nested/b', 20)
  const changes = editor.finish()
  document.edit({ changes })
  shared.catchUpChanges(document, changes)
  expect(document.text.toString()).toContain('// note')
  expect(valueOf(document, document)).toEqual({
    keep: 1,
    nested: { a: 10, b: 20 }
  })
})

it('never changes a value that it was given when a later edit goes inside of it', () => {
  const document = new EditorDocument('{ "old": [{ "at": 1 }, 2], "name": {} }')
  const { old } = valueOf(document, document) as { old: unknown }
  const editor = new TapeEditor(SharedTape.of(document).tape)
  expect(editor.setPointer('/copy', old)).toBe(true)
  expect(editor.setPointer('/copy/0/at', 5)).toBe(true)
  expect(editor.setPointer('/name', old)).toBe(true)
  expect(editor.setPointer('/name/1', 6)).toBe(true)
  expect(editor.setPointer('/copy/key', 7)).toBe(false)
  expect(old).toEqual([{ at: 1 }, 2])
  document.edit({ changes: editor.finish() })
  expect(valueOf(document, document)).toEqual({
    old: [{ at: 1 }, 2],
    name: [{ at: 1 }, 6],
    copy: [{ at: 5 }, 2]
  })
})
