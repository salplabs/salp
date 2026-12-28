import { expect, it } from 'vite-plus/test'
import { indentSnippet, parseSnippet } from './snippet'

const parse = (template: string) => {
  const { text, stops, stop, from, to } = parseSnippet(template)
  return { text, stops, fields: stop.map((number, at) => [number, text.slice(from[at], to[at])]) }
}

it('reads stops, their texts and choices, wherever a stop repeats', () => {
  expect(parse('$1 = "${1|name,title|}" (${1})$0')).toEqual({
    text: 'name = "name" (name)',
    stops: 2,
    fields: [
      [0, 'name'],
      [0, 'name'],
      [0, 'name'],
      [1, '']
    ]
  })
  expect(parse('${2:outer ${1:inner}}').fields).toEqual([
    [0, 'inner'],
    [1, 'outer inner'],
    [2, '']
  ])
  expect(parse('${1|a\\,b,c|}').text).toBe('a,b')
})

it('keeps what is no stop, and leaves out variables', () => {
  expect(parse('\\$1 $ ${ \\} $TM_FILENAME${TM_X:default}').text).toBe('$1 $ ${ } default')
  expect(parse('plain')).toEqual({ text: 'plain', stops: 1, fields: [[0, '']] })
})

it('indents lines and moves the stops along', () => {
  const { text, from } = indentSnippet(parseSnippet('{\n\t$1\n\t\t$2\n}$0'), '  ', '    ')
  expect(text).toBe('{\n      \n          \n  }')
  expect(from).toEqual([8, 19, text.length])
})
