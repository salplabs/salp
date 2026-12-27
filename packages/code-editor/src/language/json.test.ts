import { expect, it } from 'vite-plus/test'
import { json, jsonStateAfter } from './json'

const tokens = (text: string, before = '') => {
  const found: string[] = []
  json.tokenize(text, jsonStateAfter(before), (from, to, role) =>
    found.push(`${role} ${text.slice(from, to)}`)
  )
  return found
}

it('tells keys from string values', () => {
  expect(tokens('{ "a\\"b" : "c", "d": [-1.5e3, true] } // end')).toEqual([
    'property "a\\"b"',
    'string "c"',
    'property "d"',
    'number -1.5e3',
    'constant true',
    'comment // end'
  ])
})

it('continues tokens that started earlier', () => {
  expect(tokens('still */ 1', '/* a\n')).toEqual(['comment still */', 'number 1'])
  expect(tokens('/ 1', '/* a *')).toEqual(['comment /', 'number 1'])
  expect(tokens('" b", 2', '"a\\')).toEqual(['string " b"', 'number 2'])
  expect(tokens('* a */ 1', '/')).toEqual(['comment * a */', 'number 1'])
})

it('ends an unclosed string and line comment with their line', () => {
  expect(jsonStateAfter('"open\n')).toBe(0)
  expect(jsonStateAfter('// "open /*\n')).toBe(0)
  expect(jsonStateAfter('"/*" 1')).toBe(0)
})
