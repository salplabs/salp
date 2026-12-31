import { expect, it } from 'vite-plus/test'
import { EditorDocument } from '@salpland/pegea/document'
import { valueOf } from './tapeEntry'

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
