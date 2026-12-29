import { expect, it } from 'vite-plus/test'
import { javascript } from '../language/javascript'
import { json } from '../language/json'
import { plainText, type Language } from '../language/language'
import { EditorDocument } from '../model/document'
import { keepsBlocks } from './structure'

function edit(text: string, from: number, to: number, insert: string, language: Language = json) {
  const document = new EditorDocument(text, language)
  let keeps: boolean | undefined
  document.subscribe(update => {
    keeps = keepsBlocks(update, language)
  })
  document.apply([{ from, to, insert: document.text.create(insert) }])
  return { keeps, document }
}

const TEXT = '{\n  "a": [1, 2],\n  "b": {\n    "c": "x"\n  }\n}\n'

it('keeps blocks when text is typed within a line', () => {
  const at = TEXT.indexOf('1')
  expect(edit(TEXT, at, at, '23').keeps).toBe(true)
  expect(edit(TEXT, at, at + 1, '[{}]').keeps).toBe(true)
  expect(edit(TEXT, 1, 1, ' ').keeps).toBe(true)
  expect(edit(TEXT, TEXT.lastIndexOf('}'), TEXT.lastIndexOf('}'), ' ').keeps).toBe(true)
})

it('looks for blocks again when a bracket, a comment or a line begins or ends', () => {
  const at = TEXT.indexOf('1')
  expect(edit(TEXT, at, at, '{').keeps).toBe(false)
  expect(edit(TEXT, at, at, '/*').keeps).toBe(false)
  expect(edit(TEXT, at, at, '\n').keeps).toBe(false)
  expect(edit(TEXT, 0, 1, '').keeps).toBe(false)
})

it('goes by indentation without brackets', () => {
  expect(edit('a\n  b\n', 5, 5, 'c', plainText).keeps).toBe(true)
  expect(edit('a\n  b\n', 2, 2, ' ', plainText).keeps).toBe(false)
})

it('is never wrong about where the lines of a block are', () => {
  let seed = 7
  const random = (below: number) => {
    seed = (seed * 48_271) % 2_147_483_647
    return seed % below
  }
  const parts = [
    'x',
    ' ',
    '"',
    '{',
    '}',
    '(',
    ')',
    '/',
    '*',
    '\\',
    '1',
    '`',
    '\n',
    '//',
    '({',
    '})'
  ]
  /** The lines of the brackets around each line. */
  const blocks = ({ text }: EditorDocument) => {
    return Array.from({ length: text.lines }, (_, line) => {
      const opener = text.openerBefore(text.lineStart(line))
      const closer = text.closerAfter(text.lineStart(line))
      return [opener < 0 ? -1 : text.lineAt(opener), closer < 0 ? -1 : text.lineAt(closer)]
    })
  }
  let kept = 0
  for (const language of [json, javascript])
    for (let round = 0; round < 1500; round++) {
      const text = Array.from({ length: 14 }, () => parts[random(parts.length)]).join('')
      const from = random(text.length + 1)
      const to = Math.min(text.length, from + random(3))
      const { keeps, document } = edit(text, from, to, parts[random(parts.length)]!, language)
      if (!keeps) continue
      kept++
      expect(blocks(document), JSON.stringify(text)).toEqual(
        blocks(new EditorDocument(text, language))
      )
    }
  expect(kept).toBeGreaterThan(300)
})

it('checks only the changed characters inside a long table-lexed line', () => {
  const lengths: number[] = []
  const lang: Language = {
    ...json,
    findBrackets(...args) {
      if (args[0].length < 512) lengths.push(args[2] - args[1])
      return json.findBrackets!(...args)
    }
  }
  const line = 'a'.repeat(100000)
  expect(edit(line, 65536, 65536, 'x', lang).keeps).toBe(true)
  expect(lengths).toEqual([0, 1])
  expect(edit(line, 65536, 65536, '{', lang).keeps).toBe(false)
})
