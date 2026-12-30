import { expect, it } from 'vite-plus/test'
import { defineLanguage } from '../lexer'
import { jsonSpec, molangSpec } from '../lexer/examples'
import { composeFlow, stateAfter } from '../text/flow'
import { Text } from '../text/text'
import { json, lang, mcfunction, molang } from './index'

const multiline = defineLanguage({
  name: 'Multiline',
  comments: { line: '//', block: ['/*', '*/'] },
  strings: [
    { quote: '"', multiline: true, escape: '\\' },
    { quote: "'", escape: '\\' }
  ],
  brackets: '{}[]'
})

it('preserves transient states and overlapping markers at every split', () => {
  for (const [language, count] of [
    [json, 7],
    [molang, 4],
    [lang, 6],
    [mcfunction, 5],
    [jsonSpec, jsonSpec.stateCount!],
    [molangSpec, molangSpec.stateCount!],
    [multiline, 9]
  ] as const) {
    const scan = language.scan!
    for (const text of [
      '*/\n"\\"/*"\n\\\n𝄞\n/*/\n/\n*//**/\n*/',
      '*\n漢\n//"\n [ "/* \\"\n} ]\n\\"\n*/\n\\',
      '/*/\n'.repeat(48) + '*/\n"\n//\n',
      '/\n"a/b\\/c": "d/e//f"\n// g/h\n/i\n/',
      '\n'.repeat(80) + '/*\\\n///\n\n*/"\n'
    ]) {
      const flow = scan(text)
      for (let state = 0; state < count; state++)
        expect(stateAfter(flow, state)).toBe(language.advance(text, 0, text.length, state))
      for (let cut = 0; cut <= text.length; cut++)
        expect(composeFlow(scan(text.slice(0, cut)), scan(text.slice(cut)))).toBe(flow)
    }
  }
})

it('keeps distant states exact across edits to marker lines and neutral gaps', () => {
  const tokens = ['/*', '*/', '/**/', '"', '\\', '\n', '//', '🌐', '[]', '']
  let seed = 71
  const next = (limit: number) =>
    ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) >>> 8) % limit
  let source = 'value 🌐 [123]\n'.repeat(5200)
  let doc = Text.of(source, multiline)
  for (let i = 0; i < 100; i++) {
    const from = next(source.length - 3),
      to = from + next(4),
      insert = tokens[next(tokens.length)]!
    source = source.slice(0, from) + insert + source.slice(to)
    doc = doc.replace(from, to, doc.create(insert))
    for (const at of [from, 32768, 65536, doc.length])
      expect(doc.stateAt(at)).toBe(multiline.advance(source, 0, at, 0))
  }
})

it('visits only the boundary and marker lines in a sparse chunk', () => {
  const gap = '0123456789 []\n'.repeat(1000)
  const source = 'x\n' + gap + '/*\n' + gap + '*/\ny'
  let reads = 0
  // Count transition inputs directly, independently of machine speed or JIT tier.
  const text = Object.assign(new String(source), {
    charCodeAt(at: number) {
      reads++
      return source.charCodeAt(at)
    }
  })
  expect(json.scan!(text as unknown as string)).toBe(json.scan!('x\n/*\n*/\ny'))
  expect(reads).toBeLessThan(64)
})

it('does not stop at the slashes of paths', () => {
  let searches = 0
  const text = Object.assign(new String('"textures/blocks/stone"\n'.repeat(1000)), {
    indexOf(part: string, from?: number) {
      searches++
      return String.prototype.indexOf.call(this, part, from)
    }
  })
  json.scan!(text as unknown as string)
  expect(searches).toBeLessThan(4)
})

it('skips repeated complete spans only after all entry states return', () => {
  const block = '/*/\n'.repeat(128)
  const source = block.repeat(48) + '*/\n' + block.repeat(12) + '/*/\n'
  let reads = 0
  const counted = Object.assign(new String(source), {
    charCodeAt(at: number) {
      reads++
      return source.charCodeAt(at)
    }
  })
  const flow = json.scan!(counted as unknown as string)
  for (let i = 0; i < 7; i++)
    expect(stateAfter(flow, i)).toBe(json.advance(source, 0, source.length, i))
  expect(reads).toBeLessThan(4096)
})

it('resumes at the first mismatch on a long unterminated line', () => {
  for (const language of [multiline, jsonSpec, molangSpec]) {
    const part = '/*/🪸"\\'.repeat(100)
    for (const text of [part.repeat(12) + '*/"', part.repeat(7) + '!' + part.repeat(3)]) {
      const flow = language.scan!(text)
      for (let state = 0; state < language.stateCount!; state++)
        expect(stateAfter(flow, state)).toBe(language.advance(text, 0, text.length, state))
    }
  }
})
