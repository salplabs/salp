import { expect, it } from 'vite-plus/test'
import { json, jsonStateAfter } from './json'
import { runEnd, runRole, TOKEN_ROLES, TokenRuns } from './tokens'

const tokens = (text: string, before = '') => {
  const found: string[] = []
  const runs = new TokenRuns()
  json.tokenize(text, jsonStateAfter(before), runs)
  runs.finish(text.length)
  let from = 0
  for (const run of runs.data.subarray(0, runs.length)) {
    const role = TOKEN_ROLES[runRole(run)]!
    if (role !== 'plain') found.push(`${role} ${text.slice(from, runEnd(run))}`)
    from = runEnd(run)
  }
  expect(from).toBe(text.length)
  return found
}

it('tells keys from string values', () => {
  expect(tokens('{ "a\\"b" : "c", "d": [-1.5e3, true] } // end')).toEqual([
    'property "a\\"b"',
    'string "c"',
    'property "d"',
    'number -1.5e3',
    'keyword true',
    'comment // end'
  ])
})

it('continues tokens that started earlier', () => {
  expect(tokens('still */ 1', '/* a\n')).toEqual(['comment still */', 'number 1'])
  expect(tokens('/ 1', '/* a *')).toEqual(['comment /', 'number 1'])
  expect(tokens('" b", 2', '"a\\')).toEqual(['string " b"', 'number 2'])
  expect(tokens('*/ 1', '/')).toEqual(['comment */ 1'])
  expect(tokens('* a */ 1', '/')).toEqual(['comment * a */', 'number 1'])
})

it('ends an unclosed string and line comment with their line', () => {
  expect(jsonStateAfter('"open\n')).toBe(0)
  expect(jsonStateAfter('// "open /*\n')).toBe(0)
  expect(jsonStateAfter('"/*" 1')).toBe(0)
})

it('knows the state of the next line for any line', () => {
  const pieces = ['/', '*', '"', '\\', 'a', ' ', '/*', '*/']
  let seed = 1
  for (let round = 0; round < 5000; round++) {
    let line = ''
    for (let length = round % 9; length > 0; length--) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
      line += pieces[seed >>> 29]!
    }
    // Clipped windows can begin in any state.
    for (const before of ['', '/', '"', '"\\', '//', '/*\n', '/**']) {
      const state = json.tokenize(line, jsonStateAfter(before), new TokenRuns())
      expect(state, before + line).toBe(jsonStateAfter(`${before + line}\n`))
    }
  }
})
