import { expect, it } from 'vite-plus/test'
import {
  defineLanguage,
  manifestLanguage,
  TokenRuns,
  TYPE,
  endOfWord,
  TOKEN_ROLES,
  runRole
} from './index'
import { glsl, squirrel, jsonSpec, molangSpec } from './examples'
import { verifyLanguage } from './test'
import { json, molang } from '../language'
import { Text } from '../text/text'
import { EditorDocument, EditorModel, insertNewline, singleSelection } from '../index'

const script = manifestLanguage('Squirrel', squirrel)
it('compiles both escaped quotes and both comment forms into nine states', () => {
  expect(script.stateCount).toBe(9)
  verifyLanguage(script, [
    {
      source: `local x = 'a'; /* } */ print("x") // [`,
      tokens: [
        'keyword local',
        'name x',
        'operator =',
        "string 'a'",
        'comment /* } */',
        'name print',
        'string "x"',
        'comment // ['
      ],
      brackets: '()'
    }
  ])
})
it('reads shader code', () => {
  verifyLanguage(manifestLanguage('GLSL', glsl), [
    {
      source: 'uniform vec3 sky; // }\nvoid main() {}',
      tokens: [
        'keyword uniform',
        'type vec3',
        'name sky',
        'comment // }',
        'type void',
        'name main'
      ],
      brackets: '(){}'
    }
  ])
})
it('supports a multiline quote and a two-character comment', () => {
  verifyLanguage(
    defineLanguage({
      name: 'Test',
      strings: [{ quote: '`', multiline: true, escape: '\\' }],
      comments: { line: '--' },
      brackets: '()'
    }),
    [{ source: '`(\na` -- )', tokens: ['string `(', 'string a`', 'comment -- )'], brackets: '' }]
  )
})
it('matches representative hand-written colors and bracket positions', () => {
  for (const [language, hand, example] of [
    [
      jsonSpec,
      json,
      {
        source: '{"a": -1.2e+3, "b": true}',
        tokens: ['property "a"', 'number -1.2e+3', 'property "b"', 'keyword true'],
        brackets: '{}'
      }
    ],
    [
      molangSpec,
      molang,
      {
        source: 'return Math.sin(q.a * 2) // hi',
        tokens: [
          'keyword return',
          'type Math',
          'function sin',
          'type q',
          'property a',
          'operator *',
          'number 2',
          'comment // hi'
        ],
        brackets: '()'
      }
    ]
  ] as const) {
    verifyLanguage(language, [example], 1000)
    const colors = (l: typeof hand) => {
      const runs = new TokenRuns()
      l.tokenize(example.source, 0, runs)
      return runs.data.slice(0, runs.length)
    }
    expect(colors(language)).toEqual(colors(hand))
  }
})
it('rejects invalid data before compiling and bounds trusted triggers', () => {
  for (const value of [
    null,
    [],
    { strings: [{ quote: 'xx' }] },
    { strings: [{ quote: "'" }, { quote: "'" }] },
    { keywords: 'a'.repeat(4097) },
    { operators: /a/ },
    { pairs: '())' },
    { wordRole: () => 0 },
    { triggers: {} },
    { comments: { line: '' } },
    { comments: { block: ['/*', ''] } },
    { numbers: 'yes' },
    JSON.parse('{"__proto__":{}}')
  ])
    expect(() => manifestLanguage('Bad', value)).toThrow(/lexer/)
  expect(() =>
    manifestLanguage('Bad', { ...squirrel, strings: [...squirrel.strings, { quote: '`' }] })
  ).toThrow(/nine states/)
  for (const end of [-1, 0, NaN, Infinity, 1.5, 2])
    expect(() =>
      defineLanguage({ name: 'bad', triggers: { '@': () => end } }).tokenize(
        '@',
        0,
        new TokenRuns()
      )
    ).toThrow(/advance/)
  const trusted = defineLanguage({
    name: 'tags',
    triggers: {
      '@': (text, at, runs) => {
        const end = endOfWord(text, at + 1)
        runs.add(at, end, TYPE)
        return end
      }
    }
  })
  verifyLanguage(trusted, [{ source: '@tag', tokens: ['type @tag'], brackets: '' }], 50)
})
it('uses the tree after a distant edit, and smart Enter undoes in one step', () => {
  const source = '/*' + 'x'.repeat(1_000_000) + '{}'
  const doc = Text.of(source, script)
  expect(doc.stateAt(doc.length)).not.toBe(0)
  expect(doc.replace(0, 2, doc.create('')).stateAt(doc.length - 2)).toBe(0)
  const model = new EditorModel(new EditorDocument('{}', script))
  model.select(singleSelection(1))
  insertNewline(model, { tabSize: 2, unit: '  ' })
  expect(model.text.toString()).toBe('{\n  \n}')
  model.undo()
  expect(model.text.toString()).toBe('{}')
  model.dispose()
})
it('checks noninitial paint states and missing bracket support independently', () => {
  const example = { source: '()', tokens: [], brackets: '()' }
  expect(() => verifyLanguage({ ...script, tokenize: () => 0 }, [example], 0)).toThrow(
    /newline state/
  )
  expect(() => verifyLanguage(defineLanguage({ name: 'empty' }), [example], 0)).toThrow(
    /bracket finder/
  )
})
it('continues comments, escapes and operators at a distant clipped edge', () => {
  for (const [prefix, expected] of [
    ['/*/', 'comment'],
    ['//', 'comment'],
    ['"a\\"', 'string'],
    ['/**/', 'keyword']
  ]) {
    const source = prefix + ' '.repeat(256) + 'local'
    const doc = Text.of(source, script)
    const from = source.length - 5
    const runs = new TokenRuns()
    script.tokenize('local', doc.stateAt(from), runs, doc, {
      start: from,
      from,
      length: source.length
    })
    expect(runs.length).toBe(1)
    expect(TOKEN_ROLES[runRole(runs.data[0]!)]).toBe(expected)
  }
  verifyLanguage(
    script,
    [
      {
        source: 'a/b - 2 /*/*/x',
        tokens: [
          'name a',
          'operator /',
          'name b',
          'operator -',
          'number 2',
          'comment /*/*/',
          'name x'
        ],
        brackets: ''
      }
    ],
    0
  )
})

it('resolves length-mask collisions before assigning a keyword role', () => {
  const a = 'a'.repeat(32)
  const b = 'b'.repeat(64)
  const c = 'c'.repeat(32)
  verifyLanguage(defineLanguage({ name: 'Wide', keywords: a + ' ' + b }), [
    {
      source: [a, b, c].join(' '),
      tokens: ['keyword ' + a, 'keyword ' + b, 'name ' + c],
      brackets: ''
    }
  ])
})
