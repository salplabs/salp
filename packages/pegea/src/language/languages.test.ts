import { BracketList } from '../text/reading'
import { describe, expect, it } from 'vite-plus/test'
import { Text } from '../text/text'
import { javascript, json, lang, mcfunction, molang, type Language } from './index'
import { runEnd, runRole, TOKEN_ROLES, TokenRuns } from './tokens'

/** The tokens of a text as `role text`, without plain ones. */
function tokens(language: Language, source: string): string[] {
  const found: string[] = []
  let state = 0
  for (const line of source.split('\n')) {
    const runs = new TokenRuns()
    state = language.tokenize(line, state, runs)
    runs.finish(line.length)
    let from = 0
    for (const run of runs.data.subarray(0, runs.length)) {
      const role = TOKEN_ROLES[runRole(run)]!
      if (role !== 'plain') found.push(`${role} ${line.slice(from, runEnd(run))}`)
      from = runEnd(run)
    }
  }
  return found
}

function brackets(language: Language, source: string): string {
  const found = new BracketList()
  language.findBrackets!(source, 0, source.length, 0, found)
  return [...found.data.subarray(0, found.count)].map(bracket => source[bracket >> 1]).join('')
}

describe('JavaScript', () => {
  it('colors declarations, calls, members and types', () => {
    expect(
      tokens(javascript, 'const cow: Entity = world.getEntity("cow", 1.5e+3) ?? null')
    ).toEqual([
      'keyword const',
      'name cow',
      'type Entity',
      'operator =',
      'name world',
      'function getEntity',
      'string "cow"',
      'number 1.5e+3',
      'operator ?',
      'operator ?',
      'constant null'
    ])
  })

  it('colors `from` as a keyword only in front of a file', () => {
    expect(tokens(javascript, "import { a } from 'b'")).toEqual([
      'keyword import',
      'name a',
      'keyword from',
      "string 'b'"
    ])
    expect(tokens(javascript, 'from = 1')).toEqual(['name from', 'operator =', 'number 1'])
  })

  it('tells regular expressions from divisions', () => {
    expect(tokens(javascript, 'a / b / c')).toEqual([
      'name a',
      'operator /',
      'name b',
      'operator /',
      'name c'
    ])
    expect(tokens(javascript, 'x = /[/`]\\//gi.test(y)')).toEqual([
      'name x',
      'operator =',
      'string /[/`]\\//gi',
      'function test',
      'name y'
    ])
    expect(tokens(javascript, 'return /`/')).toEqual(['keyword return', 'string /`/'])
    expect(tokens(javascript, '(a) /b/ 2 // c')).toEqual([
      'name a',
      'operator /',
      'name b',
      'operator /',
      'number 2',
      'comment // c'
    ])
  })

  it('follows code in template strings to any depth', () => {
    expect(tokens(javascript, '`a ${b({ c: `${1}` })} d\ne` + 2')).toEqual([
      'string `a ',
      'function b',
      'property c',
      'string `',
      'number 1',
      'string `',
      'string  d',
      'string e`',
      'operator +',
      'number 2'
    ])
    expect(brackets(javascript, '`{${{a: `(${[1]}`}}(` + (1)')).toBe('{{{[]}}}()')
  })

  it('continues comments over lines, but not strings', () => {
    expect(tokens(javascript, "/* a\nb */ 'open\n1")).toEqual([
      'comment /* a',
      'comment b */',
      "string 'open",
      'number 1'
    ])
  })
})

it('colors Molang', () => {
  expect(tokens(molang, "v.size = math.sin(q.anim_time * 90); return 'done'; // end")).toEqual([
    'type v',
    'property size',
    'operator =',
    'type math',
    'function sin',
    'type q',
    'property anim_time',
    'operator *',
    'number 90',
    'keyword return',
    "string 'done'",
    'comment // end'
  ])
})

it('colors commands', () => {
  expect(
    tokens(mcfunction, '# say\n  /execute as @a[tag=x] at @s run tp ~ ~-1.5 ^2 "a # b"')
  ).toEqual([
    'comment # say',
    'keyword execute',
    'type @a',
    'property tag',
    'operator =',
    'type @s',
    'keyword run',
    'keyword tp',
    'number ~',
    'number ~',
    'number -1.5',
    'number ^',
    'number 2',
    'string "a # b"'
  ])
})

it('colors translations', () => {
  expect(tokens(lang, '## note\n// note\ntile.a=One = 1\t## why\nb')).toEqual([
    'comment ## note',
    'comment // note',
    'property tile.a',
    'operator =',
    'string One = 1',
    'comment \t## why',
    'property b'
  ])
})

/** What separates and confuses tokens in any of the languages. */
const PIECES = [
  ...'\'"`/*\\${}[]()=#.~@\t \n',
  ...['a', 'return', '1.5', '//', '/*', '*/', '${', 'run', '\t#', 'é']
]

it.each([javascript, json, molang, mcfunction, lang])('agrees with itself: $name', language => {
  let seed = 7
  const next = (limit: number) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    return (seed >>> 8) % limit
  }
  const runs = new TokenRuns()
  for (let round = 0; round < 6000; round++) {
    let source = ''
    for (let count = next(24); count > 0; count--) source += PIECES[next(PIECES.length)]
    let state = 0
    let position = 0
    // Every line leads to the state that the text tree has there.
    for (const line of source.split('\n')) {
      runs.reset()
      const after = language.tokenize(line, state, runs)
      runs.finish(line.length)
      for (let index = 1; index < runs.length; index++)
        expect(runEnd(runs.data[index]!), source).toBeGreaterThan(runEnd(runs.data[index - 1]!))
      state = language.advance(`${line}\n`, 0, line.length + 1, state)
      expect(after, JSON.stringify(source)).toBe(state)
      position += line.length + 1
    }
    // So does a text that is edited, cut and joined.
    let text = Text.of('', language)
    for (let at = 0; at < source.length; at += 5)
      text = text.append(text.create(source.slice(at, at + 5)))
    position = next(source.length + 1)
    if (language !== javascript)
      expect(text.stateAt(position), JSON.stringify(source)).toBe(
        language.advance(source, 0, position, 0)
      )
  }
})

it.each([
  [molang, 'math.sin(1)'],
  [json, '"minecraft:entity" : true']
] as const)('keeps context on either side of every $name cut', (language, source) => {
  const text = Text.of(source, language)
  function roles(start: number, end: number) {
    const runs = new TokenRuns()
    language.tokenize(source.slice(start, end), text.stateAt(start), runs, text, {
      from: start,
      start,
      length: text.length
    })
    runs.finish(end - start)
    const result: number[] = []
    for (const run of runs.data.subarray(0, runs.length))
      while (result.length < runEnd(run)) result.push(runRole(run))
    return result
  }
  const all = roles(0, text.length)
  for (let at = 0; at < source.length; at++)
    expect(roles(at, at + 1)).toEqual(all.slice(at, at + 1))
})

it('copies the current line without inheriting a previous long line’s capacity', () => {
  const scratch = new TokenRuns()
  for (let i = 1; i <= 8192; i++) scratch.push(i, i % 2)
  scratch.reset()
  for (let i = 1; i <= 25; i++) scratch.push(i, i % 2)
  const row = new TokenRuns()
  row.copy(scratch)
  expect(row.equals(scratch)).toBe(true)
  expect(row.data.length).toBeLessThanOrEqual(50)
})
