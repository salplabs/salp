// @vitest-environment jsdom
import { parsedState } from '../../../test/codeMirror'
import { EditorState } from '@codemirror/state'
import { describe, expect, it } from 'vitest'
import { languageExtension } from './languageSupport'
import { scopePathAt } from './scopePath'

function stateFor(language: 'jsonc' | 'javascript', doc: string) {
  return EditorState.create({ doc, extensions: [languageExtension(language)] })
}

function startsAt(state: EditorState, marker: string) {
  return scopePathAt(state, state.doc.toString().indexOf(marker)).map(segment => segment.from)
}

describe('scopePathAt', () => {
  const entity = `{
  "format_version": "1.21.0",
  "minecraft:entity": {
    "description": { "identifier": "salp:pig" },
    "components": {
      "minecraft:health": { "value": 10 },
      // comments do not count as array items
      "minecraft:type_family": { "family": [/* first */ "mob", "pig" /* x */, "farm"] }
    }
  }
}`

  it('starts nested JSON scopes at their keys and array values, outermost first', () => {
    const state = stateFor('jsonc', entity)
    expect(startsAt(state, '10')).toEqual(
      ['"minecraft:entity"', '"components"', '"minecraft:health"', '"value"'].map(key =>
        entity.indexOf(key)
      )
    )
    expect(startsAt(state, '"salp:pig"')).toEqual(
      ['"minecraft:entity"', '"description"', '"identifier"'].map(key => entity.indexOf(key))
    )
    expect(startsAt(state, '"farm"')).toEqual(
      ['"minecraft:entity"', '"components"', '"minecraft:type_family"', '"family"', '"farm"'].map(
        key => entity.indexOf(key)
      )
    )
  })

  it('marks object and array values as containers', () => {
    const state = stateFor('jsonc', entity)
    const path = scopePathAt(state, entity.indexOf('10'))
    expect(path.map(segment => segment.container)).toEqual([true, true, true, false])
  })

  it('returns an empty path at the top level', () => {
    expect(scopePathAt(stateFor('jsonc', '{}'), 0)).toEqual([])
  })

  it('locates classes, methods and function-valued variables in TypeScript', () => {
    const source = `class Spawner {
  run(count: number) {
    const tick = () => {
      return count
    }
  }
}
function setup() { return 1 }`
    const state = stateFor('javascript', source)
    expect(startsAt(state, 'return count')).toEqual([
      0,
      source.indexOf('run('),
      source.indexOf('const tick')
    ])
    expect(startsAt(state, 'return 1')).toEqual([source.indexOf('function setup')])
  })

  it('starts decorated declarations at the declaration, not the decorator', () => {
    const source = '@register()\nclass Spawner {\n  @log()\n  run() {\n    return 1\n  }\n}'
    const path = scopePathAt(stateFor('javascript', source), source.indexOf('return 1'))
    expect(path.map(segment => source.slice(segment.from, segment.from + 5))).toEqual([
      'class',
      'run()'
    ])
  })

  it('includes a class assigned to a variable once', () => {
    const source = 'const A = class B {\n  m() {\n    return 1\n  }\n}'
    expect(startsAt(stateFor('javascript', source), 'return 1')).toEqual([0, source.indexOf('m()')])
  })

  it('includes an object inside an array without treating punctuation as a scope', () => {
    const source = '{ "a": [1, { "b": 2 }] }'
    const state = stateFor('jsonc', source)
    expect(
      scopePathAt(state, source.indexOf('2')).map(segment => [segment.from, segment.container])
    ).toEqual([
      [source.indexOf('"a"'), true],
      [source.lastIndexOf('{'), true],
      [source.indexOf('"b"'), false]
    ])
  })

  it('stays fast at the end of a huge array', () => {
    const items = Array.from({ length: 100_000 }, (_, index) => `[${index},${index}]`)
    const source = `{ "v": [${items.join(',')}] }`
    // Parse the whole document as a viewport would before measuring lookups.
    const state = parsedState(stateFor('jsonc', source), source.length, 10_000)
    const pos = source.lastIndexOf('[')
    expect(scopePathAt(state, pos).map(segment => segment.from)).toEqual([
      source.indexOf('"v"'),
      pos
    ])
    const start = performance.now()
    for (let run = 0; run < 20; run++) scopePathAt(state, pos)
    expect((performance.now() - start) / 20).toBeLessThan(5)
  })
})
